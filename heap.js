// Heap size for the test processes (load engine, vendors, worker threads). Node's default (~4 GB) is too small for
// long high-TPS runs: millions of pending DLRs and message ids. Half the machine's memory, at least 2 GB and at most
// 16 GB, or SMPP_TESTER_HEAP_MB. A --max-old-space-size already in NODE_OPTIONS wins.
const os = require('os');
function heapMb() {
  const env = Number(process.env.SMPP_TESTER_HEAP_MB);
  if (env > 0) return Math.round(env);
  return Math.max(2048, Math.min(16384, Math.floor(os.totalmem() / 1048576 / 2)));
}
const heapArgs = () => /max-old-space-size/.test(process.env.NODE_OPTIONS || '') ? [] : [`--max-old-space-size=${heapMb()}`];
// Why a test process ended without saying goodbye
function exitReason(code, signal) {
  if (code === 134 || signal === 'SIGABRT') return 'it ran out of memory';
  if (signal === 'SIGKILL') return 'it was killed (out of memory on the machine?)';
  return signal ? `signal ${signal}` : `exit code ${code}`;
}
module.exports = { heapMb, heapArgs, exitReason };
