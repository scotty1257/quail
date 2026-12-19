import Foundation
import QuailProtocol

/// The user's message without the harness blocks in front of it, as the terminal shows it. A port of `stripContext` in
/// src/attachments.ts, so both clients show the same words for the same message. A `user_shell` line becomes
/// `! <command>`.
func stripContext(_ content: String) -> String {
    if let command = shellCommandLine(content) { return command }
    var out = removeFirstMatch(content, pattern: #"\n\n<reminder>[\s\S]*</reminder>\z"#)
    out = removeFirstMatch(out, pattern: #"\n\n<attached_files>[\s\S]*</attached_files>\z"#)
    // The harness can stack several blocks in front of a message, in any order, so passes repeat until none changes.
    var previous: String
    repeat {
        previous = out
        for pattern in leadingBlockPatterns {
            out = removeFirstMatch(out, pattern: pattern)
        }
    } while out != previous
    return out
}

private let leadingBlockPatterns = [
    #"^<conversation_summary>[\s\S]*?</conversation_summary>\n\n"#,
    // Code mode's project files and map, or the files changed since (LEADING_PROJECT_FILES in src/interaction/strip.ts).
    #"^<project_files>\n[\s\S]*?\n</project_files>\n\n"#,
    #"^<context>[\s\S]*?</context>\n\n"#,
    #"^<web_results[\s\S]*?</web_results>\n[^\n]*\n\n"#,
    #"^<git_status>[\s\S]*?</git_status>\n\n"#,
    #"^<api_reference>[\s\S]*?</api_reference>\n\n"#,
    #"^<hook_context>[\s\S]*?</hook_context>\n\n"#,
]

/// The `! command` line for a shell block, or nil when the block is absent or its command isn't a JSON string.
private func shellCommandLine(_ content: String) -> String? {
    let pattern = #"^<user_shell command=("(?:[^"\\]|\\.)*")"#
    guard
        let regex = try? NSRegularExpression(pattern: pattern),
        let match = regex.firstMatch(in: content, range: NSRange(content.startIndex..., in: content)),
        let quoted = Range(match.range(at: 1), in: content),
        case .string(let command)? = JSONValue.parse(String(content[quoted]))
    else {
        return nil
    }
    return "! \(command)"
}

/// Removes the first match of a pattern. Every pattern here is anchored, so the first match is the only one that can
/// apply. A pattern that fails to compile leaves the text alone; the patterns are constants and compile.
private func removeFirstMatch(_ text: String, pattern: String) -> String {
    guard
        let regex = try? NSRegularExpression(pattern: pattern),
        let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text))
    else {
        return text
    }
    return (text as NSString).replacingCharacters(in: match.range, with: "")
}
