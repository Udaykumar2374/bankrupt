# Terminal demo script

A demo of about two minutes: install the skill into a small app with known leaks, run `/bankrupt`, open one finding, then fix the app and run it again. It uses the corpus app `quill` and its fixed twin from this repository. No real app is shown.

Needs: Node.js 22.20 or later (for the `skills` installer), git, Claude Code signed in, and a terminal recorder ([asciinema](https://asciinema.org) or your screen recorder).

## 1. Setup (not recorded)

```bash
export DISABLE_TELEMETRY=1                 # the skills installer's own telemetry, off
git clone https://github.com/Udaykumar2374/bankrupt.git /tmp/bankrupt-src
rm -rf /tmp/demo && mkdir -p /tmp/demo
cp -r /tmp/bankrupt-src/corpus/leaky/quill /tmp/demo/quill
cp -r /tmp/bankrupt-src/corpus/guarded/quill /tmp/demo/quill-fixed
cd /tmp/demo/quill && git init -q && git add -A && git commit -qm init && npm ci --ignore-scripts --silent
cd /tmp/demo/quill-fixed && git init -q && git add -A && git commit -qm init && npm ci --ignore-scripts --silent
cd /tmp/demo/quill
clear
```

`npm ci` installs the app's packages so the report has no "packages not installed" note. `--ignore-scripts` runs nothing from them.

## 2. Record

```bash
asciinema rec /tmp/demo/bankrupt.cast
```

Type each command below, and pause a second after each output.

```bash
# 1. Install: one command
npx skills add Udaykumar2374/bankrupt --skill bankrupt -a claude-code -y

# 2. Run it
claude "/bankrupt"
```

The agent runs the scanner and shows its report verbatim: `HIGH RISK`, 5 confirmed findings, the per-user cost and "worst case: no upper limit". quill has no review items, so this is one turn. Exit Claude Code (`/exit`) when the report is on screen.

```bash
# 3. One finding in detail: the path, the arithmetic, the fix
node .claude/skills/bankrupt/scripts/bankrupt.mjs . --explain F2

# 4. The same app with the leaks fixed
cd ../quill-fixed
npx skills add Udaykumar2374/bankrupt --skill bankrupt -a claude-code -y
node .claude/skills/bankrupt/scripts/bankrupt.mjs .
```

The last report reads `NO CONFIRMED LEAKS in what was checked`, followed by what was checked and what was not. That wording is the point to end on: it is a leak finder, not a safety check.

Stop recording with `Ctrl-D`.

## Windows (how the README demo was recorded)

The GIF in the README was recorded on Windows 11 in Windows Terminal with PowerShell, using a screen recorder set to capture only the window. It shows step 2 above, then the same report as a web page (`--html`); the fixed twin (step 4) is not in it.

Setup (not recorded):

```powershell
$env:DISABLE_TELEMETRY = "1"
git clone https://github.com/Udaykumar2374/bankrupt.git C:\bankrupt-src
New-Item -ItemType Directory -Force C:\bankrupt-test | Out-Null
Copy-Item -Recurse C:\bankrupt-src\corpus\leaky\quill C:\bankrupt-test\quill
cd C:\bankrupt-test\quill
npm ci --ignore-scripts --silent
npx -y skills add Udaykumar2374/bankrupt --skill bankrupt -a claude-code -y
Clear-Host
```

A short folder such as `C:\bankrupt-test` keeps your user name out of the prompt and the paths in the report.

Recorded:

```powershell
claude
# in Claude Code: /bankrupt   then, once the report is on screen, scroll up to the summary box, then /exit
node .\.claude\skills\bankrupt\scripts\bankrupt.mjs . --html report.html
start report.html
```

Before cutting, look through the recording for anything private (a usage or plan notice, a session id printed on exit, other windows, notifications) and blur it; the README GIF has the usage notice and the `claude --resume` id blurred.

To make the README GIF from the recording (ffmpeg; no sound): trim the start and end, speed up the wait for the report (10x) and the typing (2x to 8x), hold the summary box for about five seconds, end on the web page, then scale to 1200 pixels wide at 8 frames a second with a 64-colour palette:

```powershell
ffmpeg -i demo.mp4 -/filter_complex cut.txt -map "[v]" -an cut.mp4
ffmpeg -i cut.mp4 -vf "fps=8,scale=1200:-1:flags=lanczos,split[x][y];[x]palettegen=max_colors=64:stats_mode=diff[p];[y][p]paletteuse=dither=none:diff_mode=rectangle" docs\demo.gif
```

`cut.txt` holds the cuts, as start:end seconds of the recording, for example:

```text
[0:v]split=4[i1][i2][i3][i4];
[i1]trim=0:9.6,setpts=(PTS-STARTPTS)/2[a];
[i2]trim=9.6:27,setpts=(PTS-STARTPTS)/10[b];
[i3]trim=30.1:30.9,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=4.6[c];
[i4]trim=73:87.9,setpts=(PTS-STARTPTS)/2[d];
[a][b][c][d]concat=n=4:v=1:a=0[v]
```

Keep the raw recording out of git; only `docs/demo.gif` is committed.

## 3. Check before publishing

- The recording shows only the corpus apps and `/tmp/demo` (or `C:\bankrupt-test`) paths: no home folder, user name, real project, other window or notification.
- `asciinema play /tmp/demo/bankrupt.cast` plays it back.
- If the install path differs in your setup, find the scanner with `ls .claude/skills/bankrupt/scripts/bankrupt.mjs`.
