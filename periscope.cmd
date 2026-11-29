@echo off
rem Windows launcher for tools\periscope.py (Python 3 from python.org or winget; OpenSSH client is built in).
rem   periscope serve build01:/work/sim/w.fst --rtl build01:/work/scariv/core/filelist.f --open
where py >nul 2>nul && (py -3 "%~dp0periscope.py" %*) || (python "%~dp0periscope.py" %*)
