# Periscope design JSON (`waveview-design/2`)

(The format id keeps the tool's former name, waveview, so that files
written before the rename still load. Format 1 files still load too; the
differences are listed at the end.)

The elaborated-design description that `periscope.py serve --rtl <file>.json`
and `rtlindex.py <file>.json` read. It is what an exporter from another
design database (a Verdi KDB, a VCS `simv.daidir` through Verdi's NPI, a
commercial linter's database) writes so that Periscope's source pane, active
annotation and driver tracing work from that database.

`rtlindex.py <sources or design.xml> -o design.json` writes the same
format from the built-in producers, which is the easiest way to see a complete
example.

## Top level

```json
{
  "format": "waveview-design/2",
  "producer": "verdi-npi",
  "root": "/abs/path/the/file/paths/are/relative/to",
  "files": ["core/rtl/backend/scariv_rob.sv", "..."],
  "modules": { "<module key>": { ... } },
  "tops": { "tb_scariv_top": "tb_scariv_top" }
}
```

- `files`: every source file the modules refer to. Locations name their
  file by its index in this list. Watched for changes
- `modules`: one entry per elaborated module. The key is unique; a module
  elaborated with different parameters may appear once per parameter set
  (`bit_cnt__W2`), with `orig` giving the source name. A parameter set that
  changed nothing in the body is written as `{"same": "<key of the first>"}`
- `tops`: the top instances, name → module key. The tree below each is in
  the modules' `kids` (one subtree per module key: the same parameters
  elaborate the same generate blocks and instances, however many times the
  module is used). A dump may add a wrapper scope above the top (Verilator's
  `TOP`); Periscope skips it. When `tops` is empty, Periscope walks
  `instances` from a top module instead

## Module

```json
{
  "orig": "scariv_rob",
  "file": "core/rtl/backend/scariv_rob.sv",
  "line": 14, "end": 655,
  "ports": [["i_clk", "input"], ["o_rob_head", "output"]],
  "params": ["ROB_W"],
  "decls":   { "r_rob_head": [0, 102, 16, "decl"] },
  "drivers": { "r_rob_head": [[0, 490, 6, "always_ff"]] },
  "loads":   { "r_rob_head": [[0, 653, 22, "read"]] },
  "gen": { "loop_CMT_DISP": 518 },
  "instances": { "<instance>": { ... } },
  "kids": { "u_alu": "scariv_alu", "loop_CMT_DISP[0]": { "u_slot": "scariv_slot" }, "loop_CMT_DISP[1]": { "u_slot": "scariv_slot" } }
}
```

- A location is `[file, line, column, kind]`: file an index into `files`
  (a path string is accepted too), line 1-based, column 0-based, pointing
  at the identifier
- `decls` kinds: `decl`, `port`, `param`
- `drivers` kinds: `assign` (continuous), `always_ff` (non-blocking or a
  clocked process), `comb` (blocking in a combinational process), `init`
  (initial block or declaration initializer). Only places inside this module;
  drivers through instance output ports come from `instances`
- `loads`: every read, kind `read`. Optional: an exporter may leave it out
  (it is most of a big design's size), and Periscope then finds the reads in
  the module's text the first time they are asked for
- Names are the source identifiers (no hierarchy, no index). Signals declared
  inside generate blocks are listed under their own name; `gen` names the
  generate blocks (label → line) so that dump scopes like `loop_CMT_DISP[1]`
  are recognised as part of the module
- `kids`: the scopes inside one instance of this module, by their elaborated
  name as a simulator dumps it (an instance array or generate loop with its
  index in brackets): an instance maps to its module key, a generate scope to
  a dict of the same shape. Generate scopes with signals only are left out
  (`gen` covers them)

## Instance

```json
{
  "module": "scariv_rob", "file": 3, "line": 272, "col": 2,
  "conns": [
    ["o_rob_head", ["w_rob_head"], 277, 4],
    ["o_out", ["w_arr", "[", "g", "]"], 32, 37]
  ]
}
```

- `module`: module key of the instantiated module; `file` as in a location
- `gen`: label of the enclosing generate block, when there is one
- `conns`: `[port, expression tokens, line, column]`. The tokens are the
  identifiers of the connected expression, as their text: a token starting
  with a letter, `_`, `$` or `\` is an identifier, with a digit or `'` a
  number, anything else an operator; a token whose kind does not follow
  from its text is `[kind, text]`. Identifiers used as an index are wrapped
  in `"["` / `"]"` so that an output port is taken to drive only the base
  signal. A positional connection has port null and is matched to `ports`
  by order. `wildcard` is true for `.*` (left out otherwise)

## Writing an exporter

`npi_export.py` is one, for Verdi's KDB (`work.lib++`, `simv.daidir`)
through the Python NPI; `rtlindex.py` runs it when `--rtl` names a KDB.
The questions an exporter has to answer from its database, per module:
ports with direction, declared signals and parameters with locations, the
left-hand side of every assignment with its kind, and every instance with
its port connections and the elaborated scope names below it (`kids`); and
once for the design, the top instances. A database API such as Verdi's NPI
exposes each of these; the exporter only maps them to this shape. Reads
(`loads`) may be left to Periscope.

## Format 1

`"format": "waveview-design/1"` wrote every location with its file path
(`["core/rtl/x.sv", 102, 16, "decl"]`), every connection token as
`[kind, text, line, column]`, always included `loads`, had no
`same` modules, and listed the instance tree flat, in `hier`
(`{"tb.u_dut.u_rob": "scariv_rob", ...}`, every instance path). On a design
of a few million instances that came to over a gigabyte; format 2 of the
same design is a few tens of megabytes. Periscope reads format 1 and turns
`hier` into `tops` and `kids`; a cached KDB export in format 1 is rewritten
in format 2 once.
