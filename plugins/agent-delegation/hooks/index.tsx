import type { Register } from 'claude-code';
import { modelsCommandHooks, registerModelsCommand, renderModelsForm } from './register';
import { refreshWorkers, renderWorkers, startWorkersPolling } from './workers';

/**
 * The plugin's one hooks module. It owns the single session.start and the
 * single AbovePrompt render hook; register.tsx and workers.tsx only export
 * plain functions, so no catch-all matchers are needed to avoid collisions.
 */
export const register: Register = on => {
  modelsCommandHooks(on);

  on('session.start', async ($, e, next) => {
    await registerModelsCommand($);
    startWorkersPolling($);
    return next(e);
  });

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e);
    if (result.agentId) refreshWorkers($);
    return result;
  });

  on('turn.complete', ($, e, next) => {
    if (e.agentId) refreshWorkers($);
    return next(e);
  });

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A survey owns the whole band: yield to it entirely.
    if (e.props.hasSurvey) return next(e);

    const workers = await renderWorkers($, e);
    const form = await renderModelsForm($, e);
    if (!workers && !form) return next(e);

    const { Box } = $.ui.resolve(e);
    return (
      <Box flexDirection="column">
        {workers}
        {form}
        {await next(e)}
      </Box>
    );
  });
};
