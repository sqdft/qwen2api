const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const dashboard = fs.readFileSync(require.resolve('../public/src/views/dashboard.vue'), 'utf8');

test('dashboard renders unsupported CLI state as hover-only gray hint', () => {
  assert.match(dashboard, /v-if="getStatusKind\(token\.email\) === 'cli_unsupported'"/);
  assert.match(dashboard, /\:title="getStatusTooltip\(token\.email\)"/);
  assert.match(dashboard, /cliUnavailableShort/);
  assert.match(dashboard, /text-slate-400/);
  // 可展开的 CLI 用量详情只在 unsupported / pending 之外的 v-else 分支中渲染
  assert.match(dashboard, /<template v-else>/);
  assert.match(dashboard, /v-if="cliExpanded"/);
});

test('dashboard renders pending CLI state as an accent hint', () => {
  assert.match(dashboard, /v-else-if="getStatusKind\(token\.email\) === 'cli_pending'"/);
  assert.match(dashboard, /cliPendingShort/);
  assert.match(dashboard, /text-indigo-500/);
});
