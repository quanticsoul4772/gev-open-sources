// Stand-in for the `claude` CLI in tests. The first argument picks the behaviour.
const mode = process.argv[2];
const env = {
  hasApiKey: 'ANTHROPIC_API_KEY' in process.env,
  hasAuthToken: 'ANTHROPIC_AUTH_TOKEN' in process.env,
  hasBaseUrl: 'ANTHROPIC_BASE_URL' in process.env,
  hasOauth: 'CLAUDE_CODE_OAUTH_TOKEN' in process.env,
  configDir: process.env.CLAUDE_CONFIG_DIR || null,
  cwd: process.cwd(),
};

if (mode === 'tree') {
  // The real CLI under a launcher: a child that must die with it. Its pid goes to the file named next.
  const { spawn } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const inner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(process.argv[3], String(inner.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'nonjson') {
  process.stdout.write('oops not json SECRET-STDOUT-TEXT');
} else if (mode === 'iserror0') {
  process.stdout.write(JSON.stringify({ is_error: true, subtype: 'error_during_execution', result: 'failed' }));
} else if (mode === 'grandchild') {
  // A leftover child that keeps the output pipes open after this process exits.
  const { spawn } = await import('node:child_process');
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit' });
  process.stdout.write(JSON.stringify({ is_error: false, subtype: 'success', structured_output: { ok: true } }));
  setTimeout(() => process.exit(0), 50);
}

if (mode === 'ok') {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    const json = Buffer.from(JSON.stringify({ is_error: false, subtype: 'success', structured_output: { quote: 'Réseau é', env, inputLength: input.length } }));
    // Split inside the two-byte "é" so a naive decoder would corrupt it.
    const cut = json.indexOf(Buffer.from('é')) + 1;
    process.stdout.write(json.subarray(0, cut));
    setTimeout(() => process.stdout.write(json.subarray(cut)), 20);
  });
} else if (mode === 'error') {
  process.stderr.write('SECRET-STDERR-TEXT');
  process.stdout.write(JSON.stringify({ is_error: true, subtype: 'error_max_turns', result: 'ran out of turns' }));
  process.exitCode = 1;
} else if (mode === 'early-exit') {
  process.exit(3);
} else if (mode === 'hang') {
  // Hangs past any test time-out, but never outlives the test run if a kill misses it.
  setTimeout(() => process.exit(0), 10_000);
}
