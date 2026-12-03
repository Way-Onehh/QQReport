# QQReport plugin

Bridges a Claude Code session to a QQ bot. Hooks report session start/stop/idle events to a local bridge daemon; the daemon talks to the QQ official bot API and injects replies from the paired developer back into the session through Claude Code's local session message pipe.

Features: watch/dev notification modes, session-id routing, plugin-side delivery acks, `/btw` side questions, optional screenshots, and a `/qqreport:status` command.

Setup (from the repository root):

```powershell
node plugin\bin\qqreport.mjs setup
node plugin\bin\qqreport.mjs pair
```

Install from the repository's local marketplace:

```text
/plugin marketplace add C:\Users\zwsoft\QQReport
/plugin install qqreport@qqreport-local
```

Or launch Claude Code with `qqreport run` (uses `--plugin-dir`). See the repository README for QQ bot setup, limitations, and security notes.
