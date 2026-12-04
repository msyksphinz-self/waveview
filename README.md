# Periscope

**A waveform viewer for RTL simulation that you and your AI agent look at together.**

GTKWave / Verdi style, in the browser. The agent drives the same screen you
see from the command line. And like a periscope, it looks at a dump that
stays far away on the build server: only what is on screen crosses the
network.

![Periscope: an agent's note, a label and the marker on the waveform](docs/images/periscope.png)

- **One view, two users.** The view lives in the viewer, not in the browser.
  `periscope.py goto --cycle 1234` from an agent moves the cursor on your
  screen; **Send to AI** hands the agent your question with what you are
  looking at.
- **The dump stays where it is.** A 3.6 GB FST on a build server opens in
  milliseconds from a laptop, over plain ssh. Nothing to install there.
- **From the wave to the RTL.** The source pane shows the value of every
  signal at the cursor and traces drivers and loads across the hierarchy.

## How it works

```mermaid
flowchart LR
    subgraph desk["Your desktop (Windows / macOS / Linux)"]
        B["Browser window<br/>waveforms, source, notes"]
        A["AI agent / your shell<br/>periscope.py add · goto · look · src"]
        V["Periscope viewer<br/>one shared view state"]
        B <--> V
        A <--> V
    end
    subgraph srv["Build server"]
        F["fstsrv / fsdbsrv<br/>reads the dump in place"]
        D[("sim.fst · sim.fsdb<br/>GBs, never copied")]
        F --- D
    end
    V <-- "ssh: only what the view asks for" --> F
```

The viewer keeps one view state (signals, cursor, notes, marks). The browser
and the CLI both edit it, so whatever an agent does shows up on your screen at
once. Dumps are read by a small C helper that answers "these signals, this
time range"; zoomed out it sends summaries, zoomed in the exact changes. The
status bar tells how little has been read: `ssh ↓ ~65 KB of 3.6 GB dump`.

The same viewer runs on the build server itself if you prefer: start it
there and forward its port (`ssh -L 8765:localhost:8765 host`; VS Code
Remote forwards it by itself).

## Getting started

Pick the way that fits. Python 3 (standard library only) is all the viewer
needs; FST support builds a small C helper the first time, against the FST
library that ships with Verilator (`verilator` on `PATH` or `VERILATOR_ROOT`,
up to 5.040). The standalone Windows and macOS builds carry everything.

### 1. On the machine with the dump

```sh
python3 periscope.py serve sim.fst --rtl rtl/filelist.f
```

It prints a URL with a token: open it in a browser (`--open` does it for
you, `--window` opens an app window). `--rtl` is optional and turns on the
source pane.

### 2. On your desktop, dump on a build server

Double-click `periscope.exe` (Windows) or `periscope.app` (macOS), or run
`python3 periscope.py serve --window`. In **Open…**, pick a host from your
`~/.ssh/config`, press **Connect**, browse to the dump and open it.

<img src="docs/images/open_dialog.png" alt="The Open dialog: a host from ssh config, a folder on it, the FST files there" width="560">

The same from a command line:

```sh
python3 periscope.py serve build01:/work/sim/w.fst --rtl build01:/work/rtl/filelist.f --open
```

ssh has to log in without a prompt (a key, with ssh-agent if it has a
passphrase; connect once from a terminal to accept the host key). The server
needs a C compiler and Verilator the first time, to build its reader.

### 3. With an AI agent

Keep the viewer open and let the agent use the CLI from any shell. It finds
the running viewer by itself: no port or token to pass.

```sh
periscope.py add '*u_rob.commit_*'               # show signals (glob or unique suffix)
periscope.py goto --cycle 1234 --span 40         # move the cursor and the view
periscope.py note "flush comes from the BRU mispredict here"
periscope.py look                                # what the viewer shows, as text
periscope.py src u_rob.r_rob_head                # its drivers, with values at the cursor
periscope.py inbox --wait 600                    # wait for a question sent with "Send to AI"
```

For Claude Code, the `wave-debug` skill in `.claude/skills/` teaches an agent
how to debug with these tools.

## A tour

**Waveforms.** Hierarchy and signal list on the left, names and values,
waves on the right. Cursor and marker with the cycle delta, drag to zoom,
jump to the next edge, search with an expression
(`commit_valid && pc == 0x80000040`), radix per row, dividers and blank rows
to group the list. A click snaps the cursor to the nearest transition of that
row. `g` on a row shows where the signal is in the hierarchy.

**Source.** Double-click a signal to open its driver. Every signal in the code
shows its value at the cursor (yellow when it just changed, red when X/Z), a
struct read by member shows that member (`i_ex_data.op1`), and an array
indexed by a genvar shows each element (`i_wb[w_idx].valid` → `[0]=1 [1]=0`).
Double-click again to keep tracing, into instances and up through ports.

![The source pane: drivers of r_rob_head, values at the cursor next to each signal](docs/images/periscope_source.png)

**Debug marks.** Right-click the waveform for named cursors (`A`, `B`, …),
arrows from one transition to another, and comments on a signal (drag a
comment's box to move it). Save the whole view to a small text file and hand
it to someone, or to an agent:

```sh
periscope.py save bug123.wvrc            # signals, cursors, arrows, comments
periscope.py serve --rc bug123.wvrc      # someone else opens exactly that view
```

```
dump    ../sim/w.fst
note    "ROB flush is one cycle late after a BRU mispredict"
divider "BRU → ROB"
signal  u_bru.o_mispredict_valid  radix=bin
signal  u_rob.flush_valid         radix=bin
cursor  A  1230c  "mispredict"  color=red
cursor  B  A+4c   "flush"       color=green
arrow   u_bru.o_mispredict_valid@A -> u_rob.flush_valid@B "4 cycles, should be 2"
```

The Open dialog lists `.wvrc` files next to the dumps: opening one opens its
dump with that view. The format is in `waverc.py`, an example in
`docs/example.wvrc`.

**Design views.** A treemap of the hierarchy (scopes sized by signals, scopes
or lines of source) and a block diagram of a scope, with interfaces grouped
into buses and the protocol told from the names (AXI4, AXI4-Lite,
AXI4-Stream, APB, AHB, CHI, TileLink, Wishbone, Avalon, valid/ready).
`periscope.py tree` and `periscope.py diagram <scope>` give the same as text.

## Features

| | |
|---|---|
| **Formats** | FST read in place (`fstsrv.c`); FSDB in place through Verdi's FsdbReader (`fsdbsrv.cc`) where Verdi is installed, else through `fsdb2vcd`; VCD |
| **Big dumps** | Opening reads only the hierarchy; views fetch tiles of what is on screen, aggregated in C when zoomed out. 3.6 GB FST: opens in 3 ms, 74 MB for the viewer, 8 MB for `fstsrv` |
| **Millions of signals** | Names kept in an on-disk index (`nameindex.py`); the tree opens a scope at a time. `--scope tb.u_dut.u_core` loads only what is below a scope. A 17-million-signal FSDB opens in about ten seconds after the first time |
| **Remote** | Dumps and RTL on another machine over ssh (`host:/path` or `ssh://host/path`); the reader and the RTL indexer are sent and built there. FST and FSDB only (a VCD has no index) |
| **Source index** | Heuristic SystemVerilog parser, `verilator --xml-only`, a design JSON, or a Verdi KDB (`work.lib++`, `simv.daidir`) through Verdi's NPI |
| **Interop** | Verdi nWave `.rc` and GTKWave `.gtkw`, read and written (dividers included) |
| **Agents** | `periscope.py` drives the viewer; `wavequery.py` answers `info / list / get / table / changes / find` on a dump with bounded text or JSON, no viewer needed |

## Command reference

`periscope.py <command>`: `serve` starts a viewer; the others talk to a
running one (the newest, or the one for `--dump`).

| Command | What it does |
|---|---|
| `serve DUMP [--rtl F] [--rc V] [--open\|--window]` | start the viewer |
| `add` · `remove` · `clear` · `divider` | the signal list |
| `goto` · `cursor` · `marker` · `zoom` · `find` · `clock` · `radix` | where you look and how |
| `look` · `src` · `tree` · `diagram` | what the viewer shows, as text |
| `note` · `annotate` · `label` · `unmark` | notes and marks for the person |
| `inbox [--wait S]` | questions sent with **Send to AI** |
| `load` · `save` · `gtkw` · `rc` | views as `.wvrc`, GTKWave and Verdi files |
| `status` | the running viewers |

`periscope.py <command> --help` gives the options. Keys in the browser: press
`?`.

<details>
<summary><b>More on remote dumps</b> (Windows command line, FSDB on a server)</summary>

From a Windows command prompt, with the dump on a Linux build server:

```bat
periscope.cmd serve build01:/work/sim/w.fst --rtl build01:/work/proj/rtl/filelist.f --rtl-root /work/proj --open
```

An FSDB is read in place by the server's Verdi (`VERDI_HOME` or `fsdb2vcd`
on the server's `PATH`; the first time builds `fsdbsrv` there). When the
server's login environment does not say where Verdi is, say it from here with
`PERISCOPE_REMOTE_ENV`, which sets variables for every command run there:

```sh
export PERISCOPE_REMOTE_ENV="VERDI_HOME=/tools/synopsys/verdi/Y-2026.03-SP2"
python3 periscope.py serve build01:/work/sim/w.fsdb --rtl build01:/work/proj/rtl/filelist.f --rtl-root /work/proj --window
```

The Open dialog has the same thing per host: its **Server env** field takes
`NAME=value` words (`VERDI_HOME=... SNPSLMD_LICENSE_FILE=...`) and remembers
them for that host. While a dump opens, the dialog says what is going on
(building the reader, listing the signals, writing and fetching the name
index) and how long it has taken; the terminal prints the same phases.

Set `PERISCOPE_SSH` to use another ssh command (e.g. `plink -batch`). A
connection that hangs ends with an error instead of waiting for ever.

For a dump with very many signals, the index lives in
`~/.cache/periscope/index` (`WAVE_INDEX_DIR` moves it, `WAVE_INDEX=0` turns it
off, `WAVE_INDEX_MIN` is the size it starts at, 1000000 by default).
</details>

<details>
<summary><b>Building the standalone apps</b></summary>

**Windows** — `dist/periscope.exe`, needs no Python, Verilator or C compiler.
Build it from WSL with a Windows Python on `PATH` and Verilator installed:

```sh
./build_windows.sh
```

Zig cross-compiles the FST helpers with a static zlib, PyInstaller packs the
rest. Double-click the exe for a window (Edge or Chrome in app mode), or drop
a `.fst` / `.vcd` / `.fsdb` on it; with arguments it is the normal command
line (`periscope.exe serve w.fst --open`).

**macOS** — `dist/periscope.app` and `dist/periscope` (the same as a plain
command). Build it on a Mac with the Xcode command line tools
(`xcode-select --install`) and `python3`:

```sh
./build_macos.sh
```

The FST library comes from an installed Verilator that still ships it (up to
5.040), otherwise the script fetches the 5.040 sources. The app is not
notarized: the first time, right-click it and choose Open, or run
`xattr -dr com.apple.quarantine periscope.app`. It is built for the CPU it was
built on.
</details>

## Files

| File | What |
|---|---|
| `periscope.py` + `periscope_ui/` | viewer server, browser UI, CLI client |
| `waverc.py` | `.wvrc` debug views: read and write (format in its docstring) |
| `wavequery.py` | text queries over a dump |
| `wavesource.py`, `fstsrv.c`, `fsdbsrv.cc` | reading FST / FSDB in place, locally or over ssh |
| `nameindex.py` | the names of a very large dump, in an index on disk |
| `remote.py` | ssh transport, building the readers on a server, remote RTL index |
| `opener.py` | the Open dialog: ssh hosts, folder listings, the app window |
| `rtlindex.py`, `ifaces.py`, `npi_export.py` | source index, bus and protocol detection, Verdi KDB export |
| `wave2img.py`, `fst2vcd_mini.c` | VCD parser; timing diagrams to SVG/PNG (needs matplotlib) |
| `build_windows.sh`, `build_macos.sh` | the standalone apps |
| `docs/guide_ja.md` | user guide (Japanese) |
| `docs/design_format.md` | design JSON format, for exporters |
| `.claude/skills/wave-debug/` | Claude Code skill: how an agent debugs with these tools |

## Tests

```sh
./run_tests.sh
```

Runs the self tests of `periscope.py`, `wavequery.py` and `rtlindex.py`. The FST
and remote checks run when the FST helper can be built (Verilator installed)
and are skipped otherwise.

## Origin and license

Periscope was called waveview until late 2026: `waveview.py`, the
`WAVEVIEW_*` environment variables and views saved under the old name
still work. Extracted from the [scariv](https://github.com/msyksphinz-self/scariv) RISC-V
core repository, history included. MIT, see [LICENSE](LICENSE).
