# The quail wakes: starting, stopping and coming back

**Why.** While the app's engine starts or restarts, the page showed a grey bar across the whole window ("Connecting…",
"Offline. Reconnecting…") that pushed everything down, changed its words with every try and offered nothing to do. The
owner asked for a much better one, and picked design A of three from mockups on 2027-01-01.

**What it does**

| Moment | Home | A conversation | Any other page |
| --- | --- | --- | --- |
| The first second | nothing | nothing | nothing |
| First start | the quail sleeps, the greeting says "Waking up…" | the quail on the message box | the quail in the corner |
| The engine stopped, and restarts | asleep again | it pecks: "Quail stopped. Starting it again…" | the same |
| The app gave up on it | "Quail can't start", Show log, Start again | the same, on the box | the same |
| Back | it wakes and hops | "Back." for a second and a half | the same |

- Nothing on the page moves when it comes or goes.
- The words stay the same from one try to the next.
- **Start again** is new: before, the app had to be quit and reopened once it gave up.
- quail web and the iPhone app show the same quail with words about the connection, and a **Try now** button.
- A try that waits for its turn (up to 30 seconds) is made at once when the network or the window comes back.

**Approaches.** A, the quail says it where the owner types (picked). B, a capsule in the title row: quiet, but it meets
long titles. C, a strip on the message box: clear about sending early, but it pushes home's greeting up.

**Not in it.** The terminal, the 3D viewer's own window, and the iPhone app's launch screen.

**How.** `web/src/starting.ts` turns the connection's states into what is shown (pure of React, with a test clock);
`web/src/views/StartQuail.tsx` draws it; `EngineSupervisor.startAgain` and `DesktopBridge.startEngine` bring the engine
back; `Connection.retryNow` skips the wait.
