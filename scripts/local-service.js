import { spawn } from 'node:child_process';
import { appendFileSync, renameSync, statSync, writeFileSync } from 'node:fs';

const [pidFile, logFile, service, ...args] = process.argv.slice(2);
const maximumBytes = 2 * 1024 * 1024;
const rotations = 3;
let logBytes = statSync(logFile, { throwIfNoEntry: false })?.size ?? 0;

function writeLog(chunk) {
  if (logBytes && logBytes + chunk.length > maximumBytes) {
    for (let index = rotations; index > 0; index -= 1) {
      const previous = index === 1 ? logFile : `${logFile}.${index - 1}`;
      try {
        renameSync(previous, `${logFile}.${index}`);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    logBytes = 0;
  }
  const data = chunk.subarray(-maximumBytes);
  appendFileSync(logFile, data, { mode: 0o600 });
  logBytes += data.length;
}

const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });

for (const stream of [child.stdout, child.stderr]) stream.on('data', writeLog);
child.on('error', () => {
  writeLog(Buffer.from(`Could not start ${service}.\n`));
});
function signalGroup(signal) {
  try {
    process.kill(-process.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

const onParentSignal = (signal) => {
  child.kill(signal);
  setTimeout(() => child.kill('SIGKILL'), 31_000).unref();
};

child.on('exit', (code) => {
  process.exitCode = code ?? 1;
  // Detach our own signal handlers before signaling any stray child processes
  // in the group, and unref the SIGKILL fallback so this wrapper exits cleanly
  // with the child's exit code instead of SIGKILLing itself.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.off(signal, onParentSignal);
  }
  process.on('SIGTERM', () => {});
  signalGroup('SIGTERM');
  setTimeout(() => signalGroup('SIGKILL'), 1000).unref();
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, onParentSignal);
}
