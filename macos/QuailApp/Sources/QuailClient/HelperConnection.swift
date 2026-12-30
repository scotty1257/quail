import Foundation
import QuailProtocol

/// Runs the desktop helper process and speaks the stdio protocol with it.
///
/// Every failure ends in a value the caller can show, never a hang: a helper that is silent is killed at the handshake
/// deadline, a helper that dies fails its pending requests and ends `messages`, and a request that gets no reply times
/// out. Stdout is read by one task in arrival order, so a reply, an event and the exit can't overtake each other.
public actor HelperConnection {
    /// What the app can't work without: sessions, turns and answering approvals.
    public static let requiredCapabilities = ["session", "turn", "decision"]

    /// The required capabilities a helper's `ready` didn't list.
    public static func missing(from capabilities: [String]) -> [String] {
        requiredCapabilities.filter { !capabilities.contains($0) }
    }

    private enum State {
        case idle
        case starting
        case running
        /// The helper has exited (or never started) and every pending call has been failed.
        case ended
    }

    /// How long stop() waits for the helper to exit after its stdin closes, then after SIGTERM.
    private static let closeGrace: Duration = .seconds(3)
    private static let terminateGrace: Duration = .seconds(2)
    /// Stdout normally ends when the helper exits. A child that inherited the pipe could hold it open, so the connection
    /// reports the exit after this long anyway.
    private static let stdoutGrace: Duration = .seconds(2)

    private let launch: HelperLaunch
    private let handshakeTimeout: Duration
    private let stderrRing = StderrRing(capacity: 64 * 1024)
    private let messageSink: AsyncStream<HelperMessage>.Continuation

    /// Event and log frames in arrival order, then .exited once. Single consumer.
    public nonisolated let messages: AsyncStream<HelperMessage>

    private var state: State = .idle
    private var process: Process?
    private var stdinHandle: FileHandle?
    private var lineReader = LineReader()
    private var stdoutEnded = false
    private var exitCode: Int32?
    private var handshake: CheckedContinuation<ReadyInfo, Error>?
    private var handshakeTimer: Task<Void, Never>?
    private var pending: [String: CheckedContinuation<ReplyOutcome, Error>] = [:]
    private var requestTimers: [String: Task<Void, Never>] = [:]
    private var requestCount = 0

    public init(launch: HelperLaunch, handshakeTimeout: Duration = .seconds(15)) {
        // A write to a helper that has died must fail with an error, not end the app with SIGPIPE.
        _ = signal(SIGPIPE, SIG_IGN)
        self.launch = launch
        self.handshakeTimeout = handshakeTimeout
        let (stream, continuation) = AsyncStream.makeStream(of: HelperMessage.self)
        messages = stream
        messageSink = continuation
    }

    // MARK: Lifecycle

    /// Spawns the helper, sends hello, and waits for ready. A reject throws `.incompatible`, an exit throws
    /// `.exited`, and a helper that is still silent at the deadline is killed and throws `.handshakeTimedOut`.
    /// The hello names `requiredCapabilities`, so a helper that lacks one refuses at once rather than failing later.
    public func start(clientName: String, clientVersion: String) async throws -> ReadyInfo {
        guard state == .idle else {
            throw ClientError.launchFailed("The helper has already been started.")
        }
        state = .starting
        let hello = FrameEncoder.hello(
            clientName: clientName, clientVersion: clientVersion, requires: Self.requiredCapabilities)
        let (chunks, chunkSink) = AsyncStream.makeStream(of: Data.self)
        try spawn(onStdout: chunkSink)
        Task { await self.consumeStdout(chunks) }
        do {
            try writeLine(hello)
        } catch {
            killProcess()
            throw ClientError.launchFailed("The helper closed its input before the handshake.")
        }
        return try await withCheckedThrowingContinuation { continuation in
            handshake = continuation
            handshakeTimer = Task {
                try? await Task.sleep(for: handshakeTimeout)
                self.handshakeDeadlinePassed()
            }
        }
    }

    /// Sends a request with a fresh id ("r1", "r2", ...) and waits for its reply, or for the timeout.
    public func request(
        _ method: String,
        _ params: [String: JSONValue],
        timeout: Duration = .seconds(60)
    ) async throws -> ReplyOutcome {
        guard state == .running else { throw ClientError.notConnected }
        requestCount += 1
        let requestId = "r\(requestCount)"
        let line: String
        switch FrameEncoder.request(requestId: requestId, method: method, params: params) {
        case .success(let text):
            line = text
        case .failure(let error):
            throw ClientError.encodingFailed(error.message)
        }
        do {
            try writeLine(line)
        } catch {
            throw ClientError.notConnected
        }
        // The write happens before the await, and the actor runs nothing else until the continuation is registered, so
        // the reply cannot arrive first.
        return try await withCheckedThrowingContinuation { continuation in
            pending[requestId] = continuation
            requestTimers[requestId] = Task {
                try? await Task.sleep(for: timeout)
                self.requestTimedOut(requestId)
            }
        }
    }

    /// Closes stdin, waits up to 3 s for the helper to exit, then terminates it: SIGTERM, and SIGKILL 2 s after that.
    public func stop() async {
        guard state == .running || state == .starting else { return }
        try? stdinHandle?.close()
        if await waitForExit(within: Self.closeGrace) { return }
        killProcess()
        if await waitForExit(within: Self.terminateGrace) { return }
        if let pid = process?.processIdentifier, pid > 0 {
            kill(pid, SIGKILL)
        }
        _ = await waitForExit(within: Self.terminateGrace)
    }

    /// The last 64 KiB of the helper's stderr, for a diagnostics view.
    public func recentStderr() -> String {
        stderrRing.text()
    }

    // MARK: Spawning

    /// Starts the process with three pipes, and wires stdout to `chunkSink` and stderr to the ring. The parent closes its
    /// copies of the child's ends, so stdout reaches end-of-file when the helper exits.
    private func spawn(onStdout chunkSink: AsyncStream<Data>.Continuation) throws {
        let process = Process()
        let stdin = Pipe()
        let stdout = Pipe()
        let stderr = Pipe()
        process.executableURL = launch.executable
        process.arguments = launch.arguments
        process.environment = launch.environment
        process.currentDirectoryURL = launch.currentDirectory
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = stderr

        stdout.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            chunkSink.yield(data)
            if data.isEmpty {
                handle.readabilityHandler = nil
                chunkSink.finish()
            }
        }
        let ring = stderrRing
        stderr.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            ring.append(data)
        }
        process.terminationHandler = { [weak self] finished in
            let code = finished.terminationStatus
            Task { await self?.processTerminated(code) }
        }

        do {
            try process.run()
        } catch {
            state = .ended
            stdout.fileHandleForReading.readabilityHandler = nil
            stderr.fileHandleForReading.readabilityHandler = nil
            chunkSink.finish()
            messageSink.finish()
            throw ClientError.launchFailed(error.localizedDescription)
        }
        try? stdout.fileHandleForWriting.close()
        try? stderr.fileHandleForWriting.close()
        try? stdin.fileHandleForReading.close()
        self.process = process
        stdinHandle = stdin.fileHandleForWriting
    }

    private func writeLine(_ text: String) throws {
        guard let stdinHandle else { throw ClientError.notConnected }
        try stdinHandle.write(contentsOf: Data((text + "\n").utf8))
    }

    private func killProcess() {
        guard let process, process.isRunning else { return }
        process.terminate()
    }

    // MARK: Reading stdout

    /// The one task that reads stdout. It handles chunks strictly in order, then reports the end of stdout.
    private func consumeStdout(_ chunks: AsyncStream<Data>) async {
        for await chunk in chunks where !chunk.isEmpty {
            for result in lineReader.push(chunk) {
                route(result)
            }
        }
        for result in lineReader.end() {
            route(result)
        }
        stdoutEnded = true
        finishIfExited(force: false)
    }

    private func route(_ result: LineResult) {
        switch result {
        case .tooLarge:
            warn(about: .tooLarge)
        case .line(let text):
            switch FrameDecoder.decode(text) {
            case .success(let frame):
                handle(frame)
            case .failure(let error):
                warn(about: error.code)
            }
        }
    }

    private func handle(_ frame: Frame) {
        switch frame {
        case .ready(let major, let minor, let engineVersion, let capabilities, let maxFrameBytes):
            completeHandshake(major: major, minor: minor, engineVersion: engineVersion, capabilities: capabilities,
                              maxFrameBytes: maxFrameBytes)
        case .reject(let message):
            // The helper exits with code 1 on its own after a reject. Killing it here would race that exit and report
            // a signal instead, so the app only closes stdin.
            failHandshake(ClientError.incompatible(message))
            try? stdinHandle?.close()
        case .reply(let requestId, let ok, let result, let error):
            completeRequest(requestId, ok: ok, result: result, error: error)
        case .event(let sessionId, let seq, let turnId, let body):
            messageSink.yield(.event(EventFrame(sessionId: sessionId, seq: seq, turnId: turnId, body: body)))
        case .log(let level, let text):
            messageSink.yield(.log(level: level, text: text))
        case .live, .saved:
            break  // The hub's news for a list of conversations, which this app doesn't have.
        case .hello, .request, .assistant, .pictures:
            // The app sends the first two itself, and the others are the hub's: a helper sends none of them.
            warn(about: .invalid)
        }
    }

    private func warn(about code: DecodeErrorCode) {
        messageSink.yield(.log(level: "warn", text: "The helper sent a line the app could not read: \(code.rawValue)"))
    }

    // MARK: Handshake

    private func completeHandshake(
        major: Int,
        minor: Int,
        engineVersion: String,
        capabilities: [String],
        maxFrameBytes: Int
    ) {
        guard handshake != nil else { return }
        let missing = Self.missing(from: capabilities)
        guard missing.isEmpty else {
            failHandshake(ClientError.incompatible(
                "The helper can't do what this app needs (\(missing.joined(separator: ", "))). "
                    + "Rebuild Quail.app and the engine from the same checkout so they match."
            ))
            killProcess()
            return
        }
        guard major == ProtocolVersion.major else {
            failHandshake(ClientError.incompatible(
                "The helper speaks desktop protocol \(major); this app speaks \(ProtocolVersion.major). "
                    + "Reinstall Quail.app so they match."
            ))
            killProcess()
            return
        }
        state = .running
        resumeHandshake(.success(ReadyInfo(
            major: major,
            minor: minor,
            engineVersion: engineVersion,
            capabilities: capabilities,
            maxFrameBytes: maxFrameBytes
        )))
    }

    private func failHandshake(_ error: ClientError) {
        guard handshake != nil else { return }
        resumeHandshake(.failure(error))
    }

    private func handshakeDeadlinePassed() {
        guard handshake != nil else { return }
        resumeHandshake(.failure(ClientError.handshakeTimedOut))
        killProcess()
    }

    private func resumeHandshake(_ result: Result<ReadyInfo, Error>) {
        guard let continuation = handshake else { return }
        handshake = nil
        handshakeTimer?.cancel()
        handshakeTimer = nil
        continuation.resume(with: result)
    }

    // MARK: Requests

    private func completeRequest(
        _ requestId: String,
        ok: Bool,
        result: [String: JSONValue]?,
        error: ReplyError?
    ) {
        guard let continuation = pending.removeValue(forKey: requestId) else { return }
        requestTimers.removeValue(forKey: requestId)?.cancel()
        if ok {
            continuation.resume(returning: .ok(result ?? [:]))
        } else if let error {
            continuation.resume(returning: .error(code: error.code, message: error.message))
        } else {
            // The decoder never produces this, but a continuation left unresumed would hang its caller until timeout.
            continuation.resume(returning: .error(code: .invalid, message: "The helper refused the request without a reason."))
        }
    }

    private func requestTimedOut(_ requestId: String) {
        requestTimers.removeValue(forKey: requestId)
        pending.removeValue(forKey: requestId)?.resume(throwing: ClientError.requestTimedOut)
    }

    // MARK: Exit

    private func processTerminated(_ code: Int32) {
        exitCode = code
        finishIfExited(force: false)
        Task {
            try? await Task.sleep(for: Self.stdoutGrace)
            self.finishIfExited(force: true)
        }
    }

    /// Ends the connection once the process has exited and its stdout is drained: fails the handshake and every pending
    /// request with the exit code, then yields `.exited` as the last message and finishes the stream.
    private func finishIfExited(force: Bool) {
        guard state != .ended, let code = exitCode, stdoutEnded || force else { return }
        state = .ended
        try? stdinHandle?.close()
        stdinHandle = nil
        process?.terminationHandler = nil
        process = nil
        resumeHandshake(.failure(ClientError.exited(code: code)))
        for continuation in pending.values {
            continuation.resume(throwing: ClientError.exited(code: code))
        }
        pending.removeAll()
        for timer in requestTimers.values {
            timer.cancel()
        }
        requestTimers.removeAll()
        messageSink.yield(.exited(code: code))
        messageSink.finish()
    }

    /// Polls until the connection has ended or `limit` passes, and reports which. Polling keeps this free of a
    /// continuation that a cancelled caller could leave waiting forever.
    private func waitForExit(within limit: Duration) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: limit)
        while state != .ended {
            if clock.now >= deadline { return false }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return true
    }
}
