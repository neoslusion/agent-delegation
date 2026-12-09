#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs, rejectUnsupported, wantsHelp } from './lib/args.mjs';

const TASK_COMMANDS = ['context-create', 'context-show', 'context-update', 'events', 'notifications', 'steer', 'interrupt'];

export async function runMain(argv, context = {}) {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || wantsHelp(argv)) return printHelp(context.out ?? process.stdout);
  if (command === 'doctor') return (await import('./lib/task-doctor.mjs')).runTaskDoctor(rest, context);
  if (command === 'providers') return (await import('./lib/provider-readiness.mjs')).runProviderReadiness(rest, context);
  if (command === 'models') return (await import('./lib/model-config.mjs')).runModels(rest, context);
  if (command === 'acp-setup') return (await import('./lib/acp-setup.mjs')).runAcpSetup(rest, context);
  if (command === 'pool') return (await import('./lib/executors/rpc-pool.mjs')).runPoolCommand(rest, context);
  if (['delegate', 'follow-up'].includes(command)) return (await import('./lib/task-dispatch.mjs')).runDispatch(command, rest, context);
  if (['diff', 'apply', 'discard'].includes(command)) return (await import('./lib/task-worktree.mjs')).runWorktreeCommand(command, rest, context);
  if (['tasks', 'wait', 'watch'].includes(command)) return (await import('./lib/terminal-tasks.mjs')).runTerminalTasks(command, rest, context);
  if (TASK_COMMANDS.includes(command)) return (await import('./lib/task-api.mjs')).runTaskApi(command, rest, context);
  if (command === 'cancel') {
    try {
      const env = context.env ?? process.env;
      if (env.AGENT_DELEGATION_WORKER === '1') throw new Error('A delegated worker cannot cancel parent tasks');
      const { opts, positionals } = parseArgs(rest);
      rejectUnsupported(opts, ['cwd', 'session-id'], 'cancel');
      if (positionals.length !== 1) throw new Error('cancel requires one task ID');
      const cwd = resolve(context.cwd ?? process.cwd(), opts.cwd ?? '.');
      const [{ taskRoot, taskSession }, { fastSelectTask }, { runMain: runCompanion }] = await Promise.all([
        import('./lib/task-api.mjs'),
        import('./lib/task-view.mjs'),
        import('./agy-companion.mjs'),
      ]);
      const snapshot = fastSelectTask(taskRoot(cwd, env), opts['session-id'] ?? taskSession(env), positionals[0]);
      return await runCompanion(['cancel', snapshot.taskId], { ...context, cwd, env, legacy: false });
    } catch (error) { (context.err ?? process.stderr).write(`error: ${error.message}\n`); return 1; }
  }
  if (command === 'run') {
    const out = context.out ?? process.stdout, err = context.err ?? process.stderr, env = context.env ?? process.env;
    try {
      if (env.AGENT_DELEGATION_WORKER === '1') throw new Error('a delegated worker cannot start a supervisor run');
      const { opts, positionals } = parseArgs(rest);
      const allowed = ['cwd', 'config', 'session-id', 'task-file', 'resume', 'supervisor-id', 'max-iterations', 'max-workers', 'integrate', 'allow-dirty', 'approve-all', 'json', 'host'];
      if (positionals.length > 1) throw new Error('Unexpected arguments; use run --task-file FILE | TASK [--max-iterations N] [--max-workers N] [--json]');
      rejectUnsupported(opts, allowed, 'run');
      if (opts['task-file'] && positionals.length) throw new Error('Use --task-file or an inline task, not both');
      const cwd = resolve(context.cwd ?? process.cwd(), opts.cwd ?? '.');
      const [{ readFileSafe }, { runSupervisor }] = await Promise.all([import('./lib/fs.mjs'), import('./lib/supervisor.mjs')]);
      const task = opts['task-file'] ? readFileSafe(resolve(cwd, opts['task-file']), { maxBytes: 2 * 1024 * 1024 }) : positionals.join(' ');
      if (!task?.trim() && !opts.resume) throw new Error('run requires a task or --task-file');
      const record = await runSupervisor({
        cwd,
        env: opts['session-id'] ? { ...env, AGENT_SESSION_ID: opts['session-id'] } : env,
        task,
        configFile: opts.config,
        resumeId: opts.resume ? (opts['supervisor-id'] ?? '') : null,
        options: {
          host: opts.host,
          maxIterations: opts['max-iterations'],
          maxWorkers: opts['max-workers'],
          integrate: opts.integrate,
          allowDirty: opts['allow-dirty'],
          approveAll: opts['approve-all'],
        },
      });
      if (opts.json) out.write(JSON.stringify(record) + '\n');
      else {
        out.write(`Supervisor ${record.status}: ${record.summary ?? record.errorMessage ?? record.phase}\n`);
        if (record.integrated) out.write('Changes were integrated into the parent worktree.\n');
      }
      return record.status === 'completed' ? 0 : 1;
    } catch (error) {
      err.write(`error: ${error.message}\n`);
      return 1;
    }
  }
  if (['configure', 'route', 'start'].includes(command)) {
    const out = context.out ?? process.stdout, err = context.err ?? process.stderr;
    try {
      if ((context.env ?? process.env).AGENT_DELEGATION_WORKER === '1' && command !== 'route') throw new Error('A delegated worker cannot configure or launch an orchestrator');
      const { opts, positionals } = parseArgs(rest, { extraBool: ['dry-run'], extraValue: ['host'] });
      if (positionals.length) throw new Error('Unexpected arguments; use configure --host codex|claude, route --role NAME --host HOST, or start [--host HOST]');
      const allowed = command === 'route' ? ['cwd', 'config', 'host', 'role', 'executor', 'model', 'effort', 'agent', 'integration', 'timeout-ms', 'json'] : ['cwd', 'config', 'host', 'dry-run'];
      rejectUnsupported(opts, allowed, command);
      const cwd = resolve(context.cwd ?? process.cwd(), opts.cwd ?? '.');
      const [{ loadDelegationConfig, resolveRoute }, { configureProject, launchHost, launchSpec }] = await Promise.all([
        import('./lib/delegation-config.mjs'),
        import('./lib/orchestration.mjs'),
      ]);
      if (command === 'configure') {
        out.write(JSON.stringify(configureProject({ cwd, host: opts.host, configFile: opts.config, dryRun: opts['dry-run'] }), null, 2) + '\n');
        return 0;
      }
      const config = loadDelegationConfig(cwd, opts.config, context.env ?? process.env);
      if (command === 'route') {
        if (!opts.role) throw new Error('route requires --role NAME');
        if (opts.host && !['codex', 'claude'].includes(opts.host)) throw new Error('--host must be codex or claude');
        const route = resolveRoute(config, opts);
        if (route.transport === 'native' && opts.host !== route.executor) throw new Error(`Native role requires host ${route.executor}; select that host or explicitly override --executor`);
        out.write(JSON.stringify(route, null, 2) + '\n');
        return 0;
      }
      const spec = launchSpec(config, opts.host);
      const report = configureProject({ cwd, host: spec.binary, configFile: opts.config, dryRun: opts['dry-run'] });
      if (opts['dry-run']) { out.write(JSON.stringify({ ...spec, configuration: report }, null, 2) + '\n'); return 0; }
      return await launchHost(spec, { cwd, env: context.env ?? process.env });
    } catch (error) { err.write(`error: ${error.message}\n`); return 1; }
  }
  const { runMain: runCompanion } = await import('./agy-companion.mjs');
  return runCompanion(argv, { ...context, legacy: false });
}

function printHelp(out) {
  out.write([
    'Agent Delegation: terminal orchestration inside your coding host',
    '  configure --host codex|claude [--dry-run]; start [--host HOST]',
    '  acp-setup [--check | --install] [--directory DIR] [--json]',
    '  pool [status | stop] [--json]',
    '  doctor [ID] [--all | --repair] [--json]',
    '  providers [--role NAME | --executor PROVIDER [--model M]] [--probe] [--json]',
    '  models [list] [--no-probe]; models set ROLE --executor E [--model M | --models M1,M2,...] [--effort E] [--transport T] [--purpose P] [--fallback ROLE] [--startup lean|full]; models unset ROLE',
    '  route --role NAME --host HOST',
    '  delegate ASSIGNMENT | --prompt-file FILE --role NAME [--executor PROVIDER --model M] [--integration ROUTE] [--worktree] [--approve-all] [--request-id KEY] [--timeout-ms N] [--wait] [--check "CMD"]... [--check-timeout-ms N]',
    '  diff ID [--stat] [--json]; apply ID [--keep] [--json]; discard ID [--json]',
    '  tasks [ID] [--all]; tasks ID --brief [--json]; wait ID [--timeout-ms 60000 | --wake]; wait ID ID... --wake [--any]; watch [ID] [--after N]',
    '  follow-up ID ASSIGNMENT [--executor PROVIDER] [--timeout-ms N] [--fresh] [--wait]',
    '  steer ID MESSAGE; interrupt ID; cancel ID',
    '  run TASK | --task-file FILE [--max-workers N] [--resume --supervisor-id ID]',
    '  context-create --context-file FILE; context-show ID; context-update ID --context-file FILE --expected-revision N',
    '  events ID [--after N --wait]; notifications [--ack]',
    'Use --cwd DIR, a stable --session-id ID, and --json for machine-readable output.',
    'Wait/watch budgets never cancel a worker. Executor limits use --timeout-ms on delegate.',
    'Other commands: config, executors, task, review, status, result.',
  ].join('\n') + '\n');
  return 0;
}

if (import.meta.main) process.exitCode = await runMain(process.argv.slice(2));
