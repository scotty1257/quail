import chalk from 'chalk';
import pkg from '../../package.json';
import { theme } from '../style';

/** `quail --help`: every subcommand and flag. Keep it in step with the tables in src/cli/commands.ts. */
export const HELP = `
${chalk.hex(theme.accent).bold('quail')} ${chalk.hex(theme.faint)(`v${pkg.version}`)} — a terminal harness for local LLMs

${chalk.bold('Usage')}
  quail [prompt]                 code mode inside a git repo, otherwise chat (/code, /work and /chat switch)
  quail chat [prompt]            chat with your assistant (memory, notes, todos, web)
  quail code [prompt]            coding agent in the current directory
  quail work [prompt]            documents and research in the current directory (edits files, runs commands)
  quail ask <question>           one-shot answer; pipe input in: ${chalk.dim('git diff | quail ask "review this"')}
  quail today                    morning briefing: calendar, reminders, todos, weather
  quail schedule                 what quail asks itself at set times: when each runs next and how it went last
  quail schedule add <when> <prompt>  ask it then, in a new conversation; it looks things up and changes nothing
                                 when: hourly, "daily 8:00", "weekdays 8:00", "weekends 9:30", "mon,thu 18:00"
  quail schedule run|rm <n>      run a schedule now, or remove it (the prompt "today" is the morning briefing)
  quail cmd <what you want>      suggest a shell command (see: quail shell-init); piped text goes with it
  quail eval [--models a,b]      benchmark models on quail's own tasks (--suite code,assistant,ask,live,v06,v06-small,v07-real)
  quail eval --tasks a,b         run only these tasks of the suites picked
  quail eval --runs 10           run each task 10 times (seeds 0–9) and report pass@1 and pass^10
  quail eval --record <dir>      keep each run's transcript and final diff as <dir>/<model>/<task>/run-<i>.json
  quail eval compare <a> <b>     did task success change between two saved eval runs, beyond noise? (--metric clean)
  quail eval --suite initiative  how well a model sorts mail and reads /tell-me-when, on made-up mail (--models, --record)
  quail eval --suggest           recommend a model per mode from past eval runs
  quail stats [--days 7]         cache reuse, prefill, reloads and tool-call failures per model
  quail profile [pin|check|use…]  pin model build, template and server settings (quail profile help)
  quail bench [run|forced|live…]  measure cache reuse, prefill and success (quail bench help)
  quail serve [port]             local HTTP API over the agent (127.0.0.1, default port 4317, needs the token it prints)
  quail web [--origin url]       serve quail to your browser (passkeys; see docs/web/deploy.md for Fly.io)
  quail web enroll               on the server: print a one-time link that adds a passkey for a new device
  quail web token <device>       on the server: print a bearer token for a machine without a browser
  quail remote login <address>   link this Mac to quail web (approve it in the browser) so memory syncs both ways
  quail remote status|logout     sync memory now and say how it went, or forget this Mac's token
  quail mail setup               connect your mail account: asks for an app password, checks it and keeps it on this Mac
  quail mail test|remove         sign in again and say how it went (--send mails you), or forget the account and password
  quail assistant                what waits for your answer, what goes out, and what quail did by itself today
  quail assistant setup|on|off   say what you want from it and turn it on, or switch it off; pause [1h | 8:00] | resume
  quail assistant yes|no|edit <n>  answer a card (--from-now-on: and stop asking); reply <n> "…" answers a question
  quail assistant back|now|settle|again|wrong <n>  undo or stop it, send it now, say whether it happened, ask again
  quail assistant may            what it may do by itself: allow <what>, end|keep|again|go-on <n>, not-now <n> [--for-good]
  quail assistant did|record     what it did, with who said yes, and what each standing yes did in the last 30 days
  quail assistant told|why|summary  what it said by itself, why <n>, and its last summary; done|later|draft <n> answers one
  quail assistant quiet|loud|unread  hear less of what is like <n> (--anyone, --never), take that back, never read mail from …
  quail assistant watch "…"      have it watch your mail for something; watching lists what for, unwatch <n> ends one
  quail keep                     do the assistant's work here while the Quail app is closed (ctrl+c ends it)
  quail models                   list local models and quail's defaults
  quail models openrouter [words]  OpenRouter models: context, price, tool calling
  quail models nvidia [words]    NVIDIA NIM models: context, vision, tool calling
  quail pull <owner/repo> [quant]  download a GGUF from Hugging Face into ~/models (--vision adds the mmproj)
  quail memory [list|add|rm|forget]  manage long-term memory (quail memories works too)
  quail sessions [list|search|rm|prune]  list, search, delete or prune saved sessions
  quail settings                 change settings with the arrow keys (the /settings page)
  quail config                   create/show the config file
  quail config list|get|set      list, read or change a setting (quail config set maxSteps 60)
  quail doctor                   check llama-server (or Ollama), models, config, keys, MCP, skills, voice, git, sandbox
  quail trust                    trust this project: its settings, instructions, agents, skills, command shell and language servers
  quail setup search             set up web search for grounding
  quail setup tinyfish           TinyFish web search: paste a key (checked, saved privately); --remove forgets it
  quail setup openrouter         connect OpenRouter: paste a key (checked, saved privately); --remove forgets it
  quail setup nvidia             connect NVIDIA NIM (build.nvidia.com, free quota); --remove forgets it
  quail shell-init [zsh|bash]    print the "?? <request>" shell widget (add to your rc file)

${chalk.bold('Options')}
  -m, --model <name>             use a specific model
  -c, --continue                 continue the latest session here
  -r, --resume <id>              resume a session by id
  -p, --print <prompt>           run one turn headless and print the answer (scripts, cron, hooks); piped text goes with it
      --auto                     code and work mode: approve edits & commands automatically; serve: allow auto: true sessions
      --port <n>                 serve, web: the port to listen on (default: 4317 for serve, web.port in the config for web)
      --token <t>                serve: the API token (default: QUAIL_SERVE_TOKEN, else a random one)
      --plan                     code mode: start in plan mode (read-only, then approve a plan)
  -w, --worktree[=name]          code mode: work in an isolated git worktree on branch quail/<name>
      --allow <rule>             add a permission rule, e.g. "run_command(npm test*)" (repeatable)
      --deny <rule>              add a deny rule (repeatable)
      --output-format <fmt>      with -p: text (default) | json | stream-json
      --think / --no-think       toggle model thinking
      --inline                   draw below the prompt (transcript stays in scrollback) instead of fullscreen
  -h, --help                     show this help
  -v, --version                  show version

Inside quail, /help lists the slash commands and your own commands.
`;
