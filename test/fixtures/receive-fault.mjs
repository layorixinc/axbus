import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const config = JSON.parse(readFileSync(process.env.AXBUS_TEST_FAULT, 'utf8'));
const receipt = readFileSync(0, 'utf8').trim().split(/\s+/);
if (config.lock) writeFileSync(config.lock, '', { flag: 'wx' });
if (config.receipt) writeFileSync(config.receipt, JSON.stringify({ commit: receipt[1], ref: receipt[2] }));
if (config.release) {
  const deadline = Date.now() + 8000;
  while (!existsSync(config.release) && Date.now() < deadline) await setTimeout(25);
}
