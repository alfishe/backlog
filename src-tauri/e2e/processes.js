// Memory and open files of the app, including the processes of its web view.
const { execFileSync } = require('child_process');
const fs = require('fs');

// macOS starts the web view's processes itself, so they are not children of the app. The
// system still knows which app each one works for.
const MAC = `
import ctypes, subprocess, sys
lib, app = ctypes.CDLL(None), int(sys.argv[1])
owner = lib.responsibility_get_pid_responsible_for_pid
total = [0, 0, 0]
for line in subprocess.check_output(["ps", "-axo", "pid=,comm="], text=True).splitlines():
    pid, name = line.split(None, 1)
    pid = int(pid)
    if pid != app and not ("com.apple.WebKit" in name and owner(pid) == owner(app)):
        continue
    usage = (ctypes.c_uint64 * 64)()
    if lib.proc_pid_rusage(pid, 0, usage) != 0:
        continue
    files = lib.proc_pidinfo(pid, 1, ctypes.c_uint64(0), ctypes.create_string_buffer(1 << 20), 1 << 20) // 8
    total = [total[0] + usage[9], total[1] + files, total[2] + 1]  # usage[9]: physical footprint
print(*total)
`;

const WINDOWS = `
$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,PrivatePageCount,HandleCount
$ids = @(APP); do { $n = $ids.Count
  $ids += @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object ProcessId)
} while ($ids.Count -gt $n)
$mine = $all | Where-Object { $ids -contains $_.ProcessId }
"$(($mine | Measure-Object PrivatePageCount -Sum).Sum) $(($mine | Measure-Object HandleCount -Sum).Sum) $(@($mine).Count)"
`;

function linux(app) {
  const parent = new Map();
  for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n)).map(Number)) {
    try { parent.set(pid, Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[1])); }
    catch { /* it has just ended */ }
  }
  const isOurs = pid => { while (pid && pid !== app) pid = parent.get(pid); return pid === app; };
  const total = [0, 0, 0];
  for (const pid of [...parent.keys()].filter(isOurs)) {
    try {
      // Shared memory is divided between the processes using it.
      const memory = /^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1] * 1024;
      const files = fs.readdirSync(`/proc/${pid}/fd`).length;
      total[0] += memory; total[1] += files; total[2]++;
    } catch { /* it has just ended */ }
  }
  return total;
}

function measure(app) {
  const run = (...command) => execFileSync(...command, { encoding: 'utf8', windowsHide: true }).trim().split(' ').map(Number);
  const [memory, files, processes] =
    process.platform === 'linux' ? linux(app)
    : process.platform === 'darwin' ? run('python3', ['-c', MAC, String(app)])
    : run('powershell', ['-NoProfile', '-Command', WINDOWS.replace('APP', app)]);
  return { memory: memory / 1e6, files, processes };
}

module.exports = { measure };
