import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { INJECTED_BUG_KINDS } from '@cockpit/protocol';
import type { InjectedBugKind } from '@cockpit/protocol';

interface E2EReport {
  status: 'healthy' | 'unhealthy' | 'blocked';
  checks: Array<{
    id: string;
    status: 'passed' | 'failed' | 'skipped' | 'blocked';
    error?: string;
    evidence?: unknown;
  }>;
}

interface CampaignResult {
  bug: InjectedBugKind | null;
  expectedCheck: string | null;
  reportPath: string;
  processStatus: number | null;
  reportStatus: E2EReport['status'];
  observedCheck?: E2EReport['checks'][number];
}

const API_URL = (process.env.API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
const timestamp = new Date().toISOString().replaceAll(':', '-');
const campaignDir = join(process.cwd(), 'artifacts', 'e2e', 'phase7', timestamp);
const expectedChecks: Record<InjectedBugKind, string> = {
  'double-join': 'L1.owner-guest-join',
  'frozen-video-live': 'L2.video-freeze-detection',
  'stale-position-live': 'L2.telemetry-freshness-transitions',
  'telemetry-swapped-between-drones': 'L2.telemetry-drone-attribution',
  'duplicate-markers-after-reconnect': 'L3.reconnect-replay-deduplication',
  'out-of-order-timeline': 'L3.late-join-catchup',
};

async function setBug(kind: InjectedBugKind, enabled: boolean): Promise<void> {
  const response = await fetch(`${API_URL}/api/control/bugs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind, enabled }),
  });
  if (!response.ok) throw new Error(`bug switch ${kind} returned ${response.status}: ${await response.text()}`);
}

async function clearBugs(): Promise<void> {
  const response = await fetch(`${API_URL}/api/control/bugs`, { method: 'DELETE' });
  if (!response.ok) throw new Error(`clearing bug switches returned ${response.status}: ${await response.text()}`);
}

async function runE2E(label: string, bug: InjectedBugKind | null): Promise<CampaignResult> {
  const reportDir = join(campaignDir, label);
  const result = spawnSync('npm', ['run', 'e2e'], {
    cwd: process.cwd(),
    env: { ...process.env, E2E_OUTPUT_DIR: reportDir },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  const reportPath = join(reportDir, 'report.json');
  const report = JSON.parse(await readFile(reportPath, 'utf8')) as E2EReport;
  const expectedCheck = bug ? expectedChecks[bug] : null;
  const observedCheck = expectedCheck
    ? report.checks.find((check) => check.id === expectedCheck)
    : undefined;
  return {
    bug,
    expectedCheck,
    reportPath,
    processStatus: result.status,
    reportStatus: report.status,
    observedCheck,
  };
}

async function main(): Promise<void> {
  await mkdir(campaignDir, { recursive: true });
  const results: CampaignResult[] = [];
  const errors: string[] = [];

  try {
    await clearBugs();
    try {
      const clean = await runE2E('clean', null);
      results.push(clean);
      if (clean.processStatus !== 0 || clean.reportStatus !== 'healthy') {
        errors.push(`clean baseline was ${clean.reportStatus} (process ${clean.processStatus})`);
      }
    } catch (error) {
      errors.push(`clean baseline: ${error instanceof Error ? error.message : String(error)}`);
    }

    for (const bug of INJECTED_BUG_KINDS) {
      await clearBugs();
      try {
        await setBug(bug, true);
        const result = await runE2E(bug, bug);
        results.push(result);
        if (result.processStatus !== 1 || result.reportStatus !== 'unhealthy') {
          errors.push(`${bug} was not reported unhealthy (process ${result.processStatus}, report ${result.reportStatus})`);
        }
        if (result.observedCheck?.status !== 'failed' || !result.observedCheck.error) {
          errors.push(`${bug} did not fail ${expectedChecks[bug]} with diagnostic evidence`);
        }
      } catch (error) {
        errors.push(`${bug}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await clearBugs();
      }
    }
  } finally {
    await clearBugs();
    await writeFile(join(campaignDir, 'campaign.json'), `${JSON.stringify({ results, errors }, null, 2)}\n`);
  }

  console.log(`Phase 7 mutation campaign: ${join(campaignDir, 'campaign.json')}`);
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  }
}

void main();
