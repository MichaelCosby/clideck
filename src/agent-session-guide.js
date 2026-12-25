const { join } = require('path');
const { profileContext } = require('./user-profile');
const { parseCommand } = require('./custom-command');

const cliPath = join(__dirname, '../bin/clideck.js');
const nodeCli = `"${process.execPath}" "${cliPath}"`;
const MAX_GUIDE_BYTES = 6 * 1024;

const AGENT_GUIDANCE_LEVELS = Object.freeze(['full', 'minimal', 'off']);
const DEFAULT_AGENT_GUIDANCE = 'minimal';

// A lighter touch than the full guide: agents keep their own messaging as the first choice and treat
// CliDeck's commands as a dependable fallback, contacting peers only when the user or the task calls for it.
const MINIMAL_GUIDE = `CliDeck session tools (when CLIDECK_SESSION_ID is set):
You are running in a CliDeck session; other sessions may be working in the same project. To contact another agent, prefer your own built-in agent messaging when you have it. Use CliDeck's commands as the fallback: when you can't find the target that way, the target is not a Claude session, or a message goes unanswered. Contact other sessions only when the user asks or the task clearly needs it.
List sessions and their ask addresses: \`clideck agents\` (\`--group\` adds the other projects in your project group, \`--all\` every project, \`--json\` details such as cwd).
Send a message that needs no answer (a report, FYI or hand-off): \`clideck tell "<target>" "<message>"\`. It works whether the target is busy or idle and returns at once; if queued, do not resend it. Use ask only when you need the answer to continue.
Ask an idle session and wait for its reply: \`clideck ask "<target>" "<message>" --timeout 10m\` (a number plus s, m or h, at most 2h). If it times out, the reply is sent to your session later; do not resend it. Add \`--steer\` to send guidance to a working session without waiting.
Start a sibling session: \`clideck create [--provider <id>] [--model <name>] [--name <name>] [--cwd <path>]\` (defaults to your agent and folder). A \`--cwd\` inside another project's folder starts it in that project; \`--project <name>\` chooses one.
When you write a document meant for the user to read, such as a plan or report, open it in a preview tab: \`clideck show <path>\` (markdown, html, pdf, images, mermaid, diffs and more).
Ask the user a question in CliDeck: \`clideck prompt "<question>" --options "A,B"\`; request feedback on an image: \`clideck annotate <image-file>\`.
If the clideck command is missing, use \`${nodeCli}\` instead. Full help: \`clideck --help\`.`;

function createAgentSessionGuide(pluginCommands = [], about = {}, level = 'full', pluginGuides = []) {
  if (level === 'off') return '';
  const base = level === 'minimal' ? MINIMAL_GUIDE : `CliDeck session tools (when CLIDECK_SESSION_ID is set):
You are one session in a CliDeck project. At the start of project work and before choosing a peer, refresh the team with \`clideck agents\`: it identifies you and current-project sessions, with idle/working/dormant status and exact ask addresses. Dormant means stopped; a saved session is not a required team role. Use \`clideck agents --all\` for other projects. Lists are snapshots: refresh after a failed contact or team change; never rely on old handoff names or ask the user to revive a session before checking current peers. Session names can indicate roles; confirm unclear responsibilities with the peer. Follow the user's assigned role and coordinate file ownership before parallel edits; peers share the working files. Only stop test processes you started, using their exact child handles or verified PIDs; never broad name, pattern, or port-based cleanup.
Use existing peers when helpful. For a missing role, ask the user to open and name a session here (e.g. Reviewer). When it appears in agents, send its project context, concrete task, scope and expected result to its printed ask address. You handle team introductions. Continue independent work while waiting. Create a team only when the work benefits.
Check current status (add \`--all\` for every project): \`clideck ask status\`.
Report, FYI or hand-off that needs no answer, to a busy or idle peer: \`clideck tell "<target>" "<message>"\`. If queued, do not resend it.
Ask an idle peer when you need the answer: \`clideck ask "<target>" "<message>" --timeout 10m\` (use ${nodeCli} instead of clideck if needed).
If that peer is working, add \`--steer\` to inject guidance immediately; steering acknowledges without waiting for an answer.
Render image/video/text/json/csv/markdown/html/pdf/mermaid/diff files in a preview tab: \`clideck show <path>\` or \`cat x.md | clideck show --stdin --kind markdown --name "Notes"\` (file kind by extension). Reusing a name replaces its open preview. HTML is a single file; embed its assets. Chart and testresults previews accept JSON through stdin with the corresponding kind. Use previews to show the user useful artifacts directly.
Ask the user a question in CliDeck: \`clideck prompt "<question>" --options "Choice A,Choice B" --timeout 10m\` (options are optional). Request visual feedback on a project image: \`clideck annotate <image-file> --timeout 10m\`. Both wait and print the user's answer to stdout; keep the command running until it answers.
Discover plugins, including disabled ones shipped with CliDeck, with \`clideck plugins\`; \`clideck plugin info <id>\` explains capabilities, setup and commands. When a disabled or missing plugin would help, suggest it. Enable shipped plugins with \`clideck plugin enable <id>\`; install third-party plugins with \`clideck plugin install <folder>\`. Install/enable/configure only when the user requests or approves it. Plugin commands return results/errors to the agent; inspect setup status rather than assuming success.
Monitors (user-authorized checks): read \`clideck monitor --help\` and run \`clideck monitor list\` first to choose a mode and avoid duplicates.
\`clideck monitor add --name "<description>" --run "<quick read-only check>" --every 5m [--mode <mode>]\`
- \`change\` (default): notify this session when output changes.
- \`items\`: inboxes/lists. Output must be a top-level JSON array of objects, each with a stable \`id\`; notify on new IDs.
- \`until-success\`: check whether a job is done, not run the job. Notify once on exit 0; exit 1 means not ready.
Only change/items silently record a baseline on the first successful check; existing items are not reported.
Use \`--at 09:00\` instead of \`--every\` for a one-shot check at the next 09:00 in the engine's timezone.
\`--wake "@project/session"\` targets another session; \`--resume-session\` lets a stopped target resume.
Checks use \`/bin/sh\` without shell profiles: use full executable paths when needed; no inline secrets. Pause/remove unneeded monitors. CliDeck must be running and the computer awake.
CLI/API failures return to the caller. Failed monitor checks retry five times at one-minute intervals. Later monitor/preview failures notify the initiating session; inspect diagnostic data and repair or remove the failed operation within the existing task. Use \`clideck errors\` to inspect notices; after checking an interrupted paste, \`clideck errors acknowledge <id>\` clears it without resend. For a broken check, use \`clideck monitor remove <id>\`, then add a corrected one. Never blindly repeat an uncertain submission.
When a monitor or timer wakes you, tell the user only if it matters: \`clideck notify "<short message>"\`. CliDeck saves the notice; connected plugins can deliver it to the user's phone.
Full command help: \`clideck --help\`; list peers/plugins as JSON with \`--json\`. If the global clideck command is missing or incompatible, use the session's exact CLI \`${nodeCli}\` for every command above. The session environment already supplies the server address and caller identity.
Keep a normal ask running for its stdout answer (--timeout is a number plus s, m or h, at most 2h); busy asks are not queued. If an ask times out after it was sent, the reply is sent to your session automatically later; do not resend it. Give peers concrete tasks and enough context to act, then assess their findings for relevance before applying them.`;
  let guide = base;
  const profile = profileContext(about, MAX_GUIDE_BYTES - Buffer.byteLength(base) - 1);
  if (profile) guide += `\n${profile}`;
  // A plugin's own instructions come before the command lines, so a long command list cannot crowd them out.
  for (const entry of pluginGuides.slice(0, 12)) {
    const line = `Plugin ${entry.pluginName}: ${entry.guide}`.replace(/\s+/g, ' ');
    if (Buffer.byteLength(`${guide}\n${line}`) > MAX_GUIDE_BYTES) continue;
    guide += `\n${line}`;
  }
  for (const command of pluginCommands.slice(0, 24)) {
    const line = `Plugin ${command.pluginName}: \`clideck ${command.usage}\` — ${command.description}`
      .replace(/\s+/g, ' ');
    if (Buffer.byteLength(`${guide}\n${line}`) > MAX_GUIDE_BYTES) break;
    guide += `\n${line}`;
  }
  return guide;
}

const AGENT_SESSION_GUIDE = createAgentSessionGuide();

function hasClaudeSystemPrompt(command, extraArgs = []) {
  return [...parseCommand(command), ...extraArgs].some((arg) => (
    typeof arg === 'string' && /^--(?:append-)?system-prompt(?:=|$)/.test(arg)
  ));
}

function hasCodexDeveloperInstructions(command, extraArgs = []) {
  const args = [...parseCommand(command), ...extraArgs];
  return args.some((arg, index) => {
    if (typeof arg !== 'string') return false;
    if (arg === '-c' || arg === '--config') return /^\s*developer_instructions\s*=/.test(args[index + 1] || '');
    return /^(?:--config=|-c=?)[\s]*developer_instructions\s*=/.test(arg);
  });
}

module.exports = {
  AGENT_GUIDANCE_LEVELS,
  AGENT_SESSION_GUIDE,
  DEFAULT_AGENT_GUIDANCE,
  createAgentSessionGuide,
  hasClaudeSystemPrompt,
  hasCodexDeveloperInstructions,
  MAX_GUIDE_BYTES,
};
