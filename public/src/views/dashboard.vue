<template>
  <AppShell :title="t('dash.title')" :subtitle="t('dash.subtitle')">
    <template #actions>
      <button type="button" class="btn btn-primary" @click="openAddAccount">
        <svg style="width:16px;height:16px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
        {{ t('dash.addAccount') }}
      </button>
      <button type="button" class="btn btn-soft" @click="openQwenRegistration">{{ t('dash.officialRegister') }}</button>
      <div class="relative">
        <button type="button" class="btn btn-soft" @click="moreOpen = !moreOpen">
          {{ t('dash.moreActions') }}
          <svg style="width:14px;height:14px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" :class="moreOpen ? 'rotate-180' : ''"><path d="M6 9l6 6 6-6" /></svg>
        </button>
        <div v-if="moreOpen" class="fixed inset-0 z-40" @click="moreOpen = false"></div>
        <transition name="pop">
          <div v-if="moreOpen" class="absolute right-0 z-50 mt-2 w-56 overflow-hidden rounded-xl border border-slate-200 bg-white py-1 shadow-xl shadow-slate-300/40">
            <button type="button" class="menu-item" :disabled="isRefreshingAll || totalItems === 0" @click="moreOpen = false; refreshAllAccounts()">
              {{ isRefreshingAll ? t('dash.refreshing') : t('dash.refreshAll') }}
            </button>
            <button type="button" class="menu-item" :disabled="isForceRefreshingAll || totalItems === 0" @click="moreOpen = false; forceRefreshAllAccounts()">
              {{ isForceRefreshingAll ? t('dash.forceRefreshing') : t('dash.forceRefresh') }}
            </button>
            <button type="button" class="menu-item" :disabled="totalItems === 0" @click="moreOpen = false; exportAccounts()">{{ t('dash.export') }}</button>
            <div class="my-1 border-t border-slate-100"></div>
            <button type="button" class="menu-item menu-item-danger" :disabled="totalItems === 0" @click="moreOpen = false; showDeleteAllConfirm = true">{{ t('dash.deleteAll') }}</button>
          </div>
        </transition>
      </div>
    </template>

    <!-- 官网注册返回提示 -->
    <transition name="fade">
      <section v-if="showRegistrationReturn" class="mb-5 flex flex-col gap-3 rounded-2xl border border-indigo-200 bg-indigo-50/80 p-4 md:flex-row md:items-center md:justify-between">
        <div>
          <h2 class="text-sm font-bold text-indigo-900">{{ t('dash.registrationReturnTitle') }}</h2>
          <p class="mt-1 text-xs leading-5 text-indigo-700">{{ t('dash.registrationReturnText') }}</p>
        </div>
        <div class="flex shrink-0 gap-2">
          <button type="button" class="btn btn-soft btn-sm" @click="dismissRegistrationReturn">{{ t('dash.later') }}</button>
          <button type="button" class="btn btn-primary btn-sm" @click="continueAfterRegistration">{{ t('dash.addRegisteredAccount') }}</button>
        </div>
      </section>
    </transition>

    <!-- 概览 -->
    <section id="channel-qwen" class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
      <article v-for="card in overviewCards" :key="card.key" class="panel px-4 py-3">
        <div class="flex items-center gap-1.5">
          <span class="h-2 w-2 rounded-full" :class="card.dot"></span>
          <span class="text-xs font-semibold text-slate-500">{{ card.label }}</span>
        </div>
        <div class="mt-1.5 text-2xl font-bold text-slate-900">{{ card.value }}</div>
      </article>
    </section>

    <!-- 通道导航：五个上游通道的账号池互相独立，可快速定位 -->
    <nav class="toolbar mb-4 gap-1.5" :aria-label="t('dash.channelTabs')">
      <span class="mr-1 shrink-0 text-xs font-semibold text-slate-500">{{ t('dash.channelTabs') }}</span>
      <button
        v-for="channel in channelNav"
        :key="channel.id"
        type="button"
        class="btn btn-sm"
        :class="activeChannel === channel.id ? 'btn-primary' : 'btn-soft'"
        @click="scrollToChannel(channel.id)">
        {{ channel.label }}
        <span class="badge badge-muted">{{ channel.count }}</span>
      </button>
      <span class="ml-auto hidden text-xs text-slate-400 md:inline">{{ t('dash.channelHealthHint') }}</span>
    </nav>

    <!-- 工具条：选择 / 分页 -->
    <div v-if="totalItems > 0" class="toolbar mb-4 justify-between">
      <div class="flex flex-wrap items-center gap-2.5">
        <label class="flex cursor-pointer select-none items-center gap-2 text-sm font-semibold text-slate-600">
          <input type="checkbox" v-model="selectAll" @change="toggleSelectAll" class="h-4 w-4 rounded accent-indigo-600" />
          {{ t('dash.selectAll') }}
        </label>
        <span v-if="selectedTokens.length" class="badge badge-info">{{ t('dash.selectedCount', { n: selectedTokens.length }) }}</span>
        <button type="button" class="btn btn-danger btn-sm" :disabled="selectedTokens.length === 0" @click="deleteSelected">
          {{ t('dash.deleteSelected', { n: selectedTokens.length }) }}
        </button>
      </div>

      <div class="flex flex-wrap items-center gap-2.5">
        <span class="text-xs text-slate-500">{{ t('dash.perPage') }}</span>
        <select v-model="pageSize" @change="changePageSize" class="field w-20 py-1.5 text-xs">
          <option :value="10">10</option>
          <option :value="20">20</option>
          <option :value="50">50</option>
          <option :value="100">100</option>
          <option :value="200">200</option>
        </select>
        <span class="text-xs text-slate-500">{{ t('dash.totalItems', { n: totalItems }) }}</span>
        <div class="flex items-center gap-1.5">
          <button type="button" class="btn btn-soft btn-sm" :disabled="currentPage === 1" @click="changePage(currentPage - 1)">{{ t('dash.prevPage') }}</button>
          <span class="min-w-[54px] text-center text-xs font-semibold text-slate-600">{{ currentPage }} / {{ totalPages || 1 }}</span>
          <button type="button" class="btn btn-soft btn-sm" :disabled="currentPage === totalPages || totalPages === 0" @click="changePage(currentPage + 1)">{{ t('dash.nextPage') }}</button>
        </div>
      </div>
    </div>

    <!-- 加载 / 错误 / 空态 -->
    <StateBlock
      v-if="isLoading && totalItems === 0"
      type="loading"
      class="min-h-[360px]"
      :title="t('dash.loadingAccounts')" />
    <StateBlock
      v-else-if="loadError"
      type="error"
      class="min-h-[360px]"
      :title="loadError"
      :description="t('dash.loadFailedHint')"
      retryable
      :retry-text="t('common.retry')"
      @retry="getTokens" />
    <StateBlock
      v-else-if="totalItems === 0"
      type="empty"
      class="min-h-[360px]"
      :title="t('dash.emptyTitle')"
      :description="t('dash.emptyDescription')">
      <div class="mt-2 flex flex-col justify-center gap-2.5 sm:flex-row">
        <button type="button" class="btn btn-soft" @click="openQwenRegistration">{{ t('dash.officialRegister') }}</button>
        <button type="button" class="btn btn-primary" @click="openAddAccount">{{ t('dash.addAccount') }}</button>
      </div>
      <p class="mt-4 text-xs text-slate-400">{{ t('dash.emptyHint') }}</p>
    </StateBlock>

    <!-- 账号列表 -->
    <div v-else class="grid gap-4" :class="displayedTokens.length > 2 ? 'grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3' : 'grid-cols-1 xl:grid-cols-2'">
      <article v-for="token in displayedTokens"
               :key="token.email"
               class="panel flex flex-col overflow-hidden transition-shadow hover:shadow-xl hover:shadow-slate-300/40"
               :class="[isSelected(token.email) ? 'ring-2 ring-indigo-400' : '', isOnCooldown(token.email) ? 'opacity-80' : '']">
        <!-- 卡片头部 -->
        <div class="flex items-center gap-2.5 border-b border-slate-200/70 px-4 py-3">
          <input type="checkbox"
                 :checked="isSelected(token.email)"
                 @change="toggleSelect(token.email)"
                 class="h-4 w-4 shrink-0 rounded accent-indigo-600" />
          <button type="button"
                  class="min-w-0 flex-1 truncate text-left text-sm font-bold text-slate-900 hover:text-indigo-700"
                  :title="t('dash.copy') + ' · ' + token.email"
                  @click="copyToClipboard(token.email)">{{ token.email }}</button>
          <span class="badge shrink-0" :class="statusTone(token.email)" :title="getStatusTooltip(token.email)">
            <span class="h-1.5 w-1.5 rounded-full" :class="statusDot(token.email)"></span>
            {{ statusLabel(token.email) }}
            <span v-if="isOnCooldown(token.email)" class="font-mono">{{ getCountdown(token.email) }}</span>
          </span>
        </div>

        <!-- 明细 -->
        <div class="divide-y divide-slate-100 px-4 py-1.5">
          <div class="kv">
            <span class="kv-k">{{ t('dash.fieldPassword') }}</span>
            <button type="button" class="kv-v font-mono hover:text-indigo-700" :title="t('dash.copy')" @click="copyToClipboard(token.password)">{{ token.password }}</button>
          </div>
          <div class="kv">
            <span class="kv-k">Token</span>
            <span class="kv-v font-mono text-xs text-slate-500">{{ token.token }}</span>
          </div>
          <div class="kv">
            <span class="kv-k">{{ t('dash.fieldExpires') }}</span>
            <span class="kv-v text-xs">{{ new Date(token.expires * 1000).toLocaleString() }}</span>
          </div>
          <div class="kv">
            <span class="kv-k">{{ t('dash.fieldProxy') }}</span>
            <button v-if="token.proxy" type="button" class="kv-v font-mono text-xs hover:text-indigo-700" :title="token.proxy" @click="copyToClipboard(token.proxy)">{{ token.proxy }}</button>
            <span v-else class="kv-v text-xs text-slate-400">{{ t('dash.proxyNone') }}</span>
          </div>
        </div>

        <!-- 用量 -->
        <div class="stat-box mx-4 mb-3 mt-2 px-3.5 py-3">
          <div class="flex items-baseline justify-between gap-2 text-sm">
            <span class="text-slate-500">{{ t('dash.acct.chatToday') }}</span>
            <span class="font-semibold text-slate-800">
              <span :title="String(getAccountStats(token.email).chat.input)">{{ formatCompact(getAccountStats(token.email).chat.input) }}</span>
              <span class="mx-1 text-slate-400">in /</span>
              <span :title="String(getAccountStats(token.email).chat.output)">{{ formatCompact(getAccountStats(token.email).chat.output) }}</span>
              <span class="ml-1 text-slate-400">out</span>
            </span>
          </div>

          <div v-if="['cli_unsupported', 'cli_disabled'].includes(getStatusKind(token.email))" class="mt-1.5 flex items-baseline justify-between gap-2 text-sm" :title="getStatusTooltip(token.email)">
            <span class="text-slate-400">{{ t('dash.acct.cliToday') }}</span>
            <span class="font-semibold text-slate-400">{{ t('dash.acct.cliUnavailableShort') }}</span>
          </div>
          <div v-else-if="getStatusKind(token.email) === 'cli_pending'" class="mt-1.5 flex items-baseline justify-between gap-2 text-sm" :title="getStatusTooltip(token.email)">
            <span class="text-slate-400">{{ t('dash.acct.cliToday') }}</span>
            <span class="font-semibold text-indigo-500">{{ t('dash.acct.cliPendingShort') }}</span>
          </div>
          <template v-else>
            <button type="button" class="mt-1.5 flex w-full items-baseline justify-between gap-2 text-left text-sm" @click="toggleCliExpanded">
              <span class="text-slate-500 hover:text-slate-800">{{ t('dash.acct.cliToday') }}</span>
              <span class="flex items-center gap-1 font-semibold text-slate-800">
                {{ getCliRequestNumber(token.email) }} / {{ getCliQuotaLimit(token.email) }} {{ t('dash.acct.calls') }}
                <svg style="width:12px;height:12px" class="text-slate-400 transition-transform" :class="cliExpanded ? 'rotate-180' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
              </span>
            </button>
            <transition name="fade">
              <div v-if="cliExpanded" class="mt-2 space-y-1.5">
                <div class="h-1.5 overflow-hidden rounded-full bg-slate-200">
                  <div class="h-full transition-all duration-300" :style="{ width: getCliProgressPct(token.email) + '%' }" :class="getCliProgressColor(token.email)"></div>
                </div>
                <div class="flex justify-between text-xs text-slate-500">
                  <span>{{ t('dash.acct.cliSuccess') }}: {{ getAccountStats(token.email).cli.calls }}</span>
                  <span>
                    <span :title="String(getAccountStats(token.email).cli.input)">{{ formatCompact(getAccountStats(token.email).cli.input) }}</span>
                    in /
                    <span :title="String(getAccountStats(token.email).cli.output)">{{ formatCompact(getAccountStats(token.email).cli.output) }}</span>
                    out
                  </span>
                </div>
              </div>
            </transition>
          </template>
        </div>

        <!-- 操作 -->
        <div class="mt-auto flex flex-wrap gap-2 border-t border-slate-200/70 px-4 py-3">
          <button type="button" class="btn btn-primary btn-sm flex-1" :disabled="qwenBinding.state === 'waiting_login'" @click="startQwenRebind(token.email)">
            {{ t('dash.acct.rebind') }}
          </button>
          <button type="button" class="btn btn-soft btn-sm flex-1" @click="openEditProxy(token)">{{ t('dash.editProxy') }}</button>
          <button type="button" class="btn btn-success btn-sm flex-1" :disabled="refreshingTokens.includes(token.email)" @click="refreshToken(token.email)">
            <svg v-if="refreshingTokens.includes(token.email)" class="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="m4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
            {{ refreshingTokens.includes(token.email) ? t('dash.refreshing') : t('dash.refreshToken') }}
          </button>
          <button type="button" class="btn btn-soft btn-sm flex-1" @click="toggleQwenAccount(token)">{{ token.enabled === false ? t('dash.acct.enable') : t('dash.acct.disable') }}</button>
          <button type="button" class="btn btn-soft btn-sm flex-1" @click="resetQwenAccount(token.email)">{{ t('dash.acct.resetCooldown') }}</button>
          <button type="button" class="btn btn-soft btn-sm flex-1" :disabled="probingAccounts.includes(token.email)" @click="probeQwenAccount(token.email)">{{ probingAccounts.includes(token.email) ? t('dash.acct.probing') : t('dash.acct.probe') }}</button>
          <button type="button" class="btn btn-soft btn-sm flex-1" @click="loadKeeperStatus()">{{ t('dash.acct.keeper') }}</button>
          <button type="button" class="btn btn-danger btn-sm flex-1" @click="deleteToken(token.email)">{{ t('dash.deleteAccount') }}</button>
        </div>
        <div v-if="probeResults[token.email]" class="mx-4 mb-3 rounded-xl border px-3 py-2 text-xs leading-5" :class="probeResults[token.email].available ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-700'">
          <div class="font-semibold">{{ t('dash.acct.probeResult') }}：{{ probeResults[token.email].available ? t('dash.acct.probeAvailable') : t('dash.acct.probeUnavailable') }}</div>
          <div v-for="check in probeResults[token.email].checks || []" :key="check.name">{{ check.ok ? '✓' : '✗' }} {{ check.name }}: {{ check.detail }}</div>
        </div>
        <div v-if="keeperStatus[token.email]" class="mx-4 mb-3 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs leading-5 text-sky-800">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span>{{ t('dash.acct.keeperStatus', { min: Math.max(0, Math.round((keeperStatus[token.email].expiresInSeconds || 0) / 60)), running: keeperStatus[token.email].browserRunning ? t('dash.acct.keeperRunning') : t('dash.acct.keeperIdle') }) }}</span>
            <button type="button" class="btn btn-soft btn-sm" @click="refreshKeeper(token.email)">{{ t('dash.acct.keeperRefresh') }}</button>
          </div>
        </div>
      </article>
    </div>

    <!-- 删除全部确认 -->
    <div v-if="showDeleteAllConfirm" class="modal-mask" @click.self="showDeleteAllConfirm = false">
      <div class="modal-card max-w-md">
        <h2 class="text-lg font-bold text-rose-600">{{ t('dash.dangerTitle') }}</h2>
        <p class="mt-2.5 text-sm leading-6 text-slate-600">{{ t('dash.dangerText', { n: totalItems }) }}</p>
        <div class="mt-5 flex justify-end gap-2.5">
          <button type="button" class="btn btn-soft" @click="showDeleteAllConfirm = false">{{ t('dash.cancel') }}</button>
          <button type="button" class="btn btn-danger" @click="deleteAllAccounts">{{ t('dash.confirmDelete') }}</button>
        </div>
      </div>
    </div>

    <!-- 添加账号 -->
    <div v-if="showAddModal" class="modal-mask items-start overflow-y-auto py-8" @click.self="closeAddModal">
      <div class="modal-card flex max-h-[calc(100vh-4rem)] flex-col p-0" :class="addMode === 'batch' ? 'max-w-3xl' : 'max-w-md'">
        <div class="flex shrink-0 gap-1 border-b border-slate-200 px-4 pt-4">
          <button type="button"
                  :class="['rounded-t-lg px-4 py-2.5 text-sm font-bold transition-colors', addMode === 'single' ? 'border-b-2 border-indigo-600 text-indigo-700' : 'text-slate-500 hover:text-slate-800', isBatchAdding ? 'cursor-not-allowed opacity-50' : '']"
                  @click="!isBatchAdding && (addMode = 'single')">{{ t('dash.singleAdd') }}</button>
          <button type="button"
                  :class="['rounded-t-lg px-4 py-2.5 text-sm font-bold transition-colors', addMode === 'batch' ? 'border-b-2 border-indigo-600 text-indigo-700' : 'text-slate-500 hover:text-slate-800', isBatchAdding ? 'cursor-not-allowed opacity-50' : '']"
                  @click="!isBatchAdding && (addMode = 'batch')">{{ t('dash.batchAdd') }}</button>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto p-5">
          <transition name="fade" mode="out-in">
            <div v-if="addMode === 'single'" key="single">
              <div class="mb-4 flex items-start justify-between gap-3 rounded-xl border border-indigo-100 bg-indigo-50/70 p-3.5">
                <div>
                  <p class="text-sm font-bold text-indigo-900">{{ t('dash.registerHelperTitle') }}</p>
                  <p class="mt-1 text-xs leading-5 text-indigo-700">{{ t('dash.registerHelperText') }}</p>
                </div>
                <button type="button" class="btn btn-primary btn-sm shrink-0" @click="openQwenRegistration">{{ t('dash.officialRegister') }}</button>
              </div>

              <div class="space-y-3.5">
                <div>
                  <label class="field-label">Email</label>
                  <input v-model="newAccount.email" type="email" class="field" placeholder="name@example.com" />
                </div>
                <div>
                  <label class="field-label">Password</label>
                  <input v-model="newAccount.password" type="password" class="field" />
                </div>
                <div>
                  <label class="field-label">{{ t('dash.proxyLabel') }}</label>
                  <input v-model="newAccount.proxy" type="text" :placeholder="t('dash.proxyPlaceholder')"
                         class="field" :class="newAccountProxyValid ? '' : 'border-rose-400 focus:border-rose-500 focus:ring-rose-100'" />
                  <p v-if="!newAccountProxyValid" class="mt-1.5 text-xs font-semibold text-rose-600">{{ t('msg.proxyInvalid') }}</p>
                </div>
              </div>

              <div class="mt-5 flex justify-end gap-2.5">
                <button type="button" class="btn btn-soft" @click="closeAddModal">{{ t('dash.cancel') }}</button>
                <button type="button" class="btn btn-primary" :disabled="!newAccountProxyValid" @click="addToken">{{ t('dash.add') }}</button>
              </div>
            </div>

            <div v-else key="batch">
              <div>
                <label class="field-label">{{ t('dash.batchLabel') }}</label>
                <textarea v-model="batchAccounts" :disabled="isBatchAdding" rows="6" class="field resize-none font-mono text-xs leading-6"></textarea>
              </div>

              <div v-if="batchTask" class="mt-4 rounded-xl border border-slate-200 bg-white/70 p-4">
                <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                  <div class="flex items-center gap-2.5">
                    <span class="badge" :class="batchTaskStatusClass">{{ batchTaskStatusText }}</span>
                    <span class="text-sm text-slate-600">{{ batchTask.message }}</span>
                  </div>
                  <div class="text-xs text-slate-400">{{ t('dash.taskId') }} <span class="font-mono">{{ batchTask.taskId }}</span></div>
                </div>

                <div class="mt-3.5">
                  <div class="mb-1.5 flex items-center justify-between text-xs text-slate-500">
                    <span>{{ t('dash.progress') }}</span>
                    <span>{{ batchTask.completed }}/{{ batchTask.total }} · {{ batchTask.progress.toFixed(0) }}%</span>
                  </div>
                  <div class="h-2 overflow-hidden rounded-full bg-slate-200">
                    <div class="h-full rounded-full bg-indigo-600 transition-all duration-500" :style="batchTaskProgressStyle"></div>
                  </div>
                </div>

                <div class="mt-3.5 grid grid-cols-2 gap-2.5 md:grid-cols-5">
                  <div class="stat-box"><div class="stat-label">{{ t('dash.total') }}</div><div class="stat-value">{{ batchTask.total }}</div></div>
                  <div class="stat-box"><div class="stat-label text-emerald-600">{{ t('dash.success') }}</div><div class="stat-value text-emerald-700">{{ batchTask.success }}</div></div>
                  <div class="stat-box"><div class="stat-label text-rose-600">{{ t('dash.failed') }}</div><div class="stat-value text-rose-700">{{ batchTask.failed }}</div></div>
                  <div class="stat-box"><div class="stat-label text-amber-600">{{ t('dash.skipped') }}</div><div class="stat-value text-amber-700">{{ batchTask.skipped }}</div></div>
                  <div class="stat-box"><div class="stat-label text-slate-500">{{ t('dash.invalid') }}</div><div class="stat-value">{{ batchTask.invalid }}</div></div>
                </div>

                <div v-if="batchTask.activeEmails?.length" class="mt-3.5">
                  <div class="text-xs font-semibold text-slate-500">{{ t('dash.processing') }}</div>
                  <div class="mt-1.5 flex flex-wrap gap-1.5">
                    <span v-for="email in batchTask.activeEmails" :key="email" class="badge badge-info">{{ email }}</span>
                  </div>
                </div>

                <div v-if="batchTask.recentResults?.length" class="mt-3.5">
                  <div class="mb-1.5 text-xs font-semibold text-slate-500">{{ t('dash.recentResults') }}</div>
                  <div class="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                    <div v-for="item in batchTask.recentResults" :key="`${item.email}-${item.status}-${item.message}`"
                         class="flex items-start justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5">
                      <div class="min-w-0">
                        <div class="truncate text-sm font-semibold text-slate-800">{{ item.email }}</div>
                        <div class="mt-0.5 text-xs text-slate-500">{{ item.message }}</div>
                      </div>
                      <span class="badge shrink-0" :class="item.status === 'success' ? 'badge-ok' : 'badge-bad'">
                        {{ item.status === 'success' ? t('dash.success') : t('dash.failed') }}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div class="mt-5 flex justify-end gap-2.5">
                <button type="button" class="btn btn-soft" @click="closeAddModal">{{ isBatchAdding ? t('dash.continueBackground') : t('dash.close') }}</button>
                <button type="button" class="btn btn-primary" :disabled="isBatchAdding" @click="addBatchTokens">{{ isBatchAdding ? t('dash.batchRunning') : t('dash.batchStart') }}</button>
              </div>
            </div>
          </transition>
        </div>
      </div>
    </div>

    <!-- MiniMax 账号（独立分区：与 Qwen / z.ai / Kimi 账号池完全隔离） -->
    <section class="panel mb-4 mt-6 overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 px-4 py-3">
        <div class="flex items-center gap-2.5">
          <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-orange-500 to-red-500 text-xs font-black text-white">M</span>
          <h2 id="channel-minimax" class="scroll-mt-4 text-sm font-bold text-slate-900">{{ t('dash.minimax.title') }}</h2>
          <span class="badge badge-info">{{ t('dash.minimax.availableCount', { n: minimaxHealth.available, total: minimaxHealth.total }) }}</span>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn btn-soft btn-sm" :disabled="minimaxBinding.state === 'waiting_login'" @click="startMinimaxBinding">
            {{ minimaxBinding.state === 'waiting_login' ? t('dash.minimax.bindingRunning') : t('dash.minimax.bindAccount') }}
          </button>
          <button type="button" class="btn btn-primary btn-sm" @click="openMinimaxHarModal">{{ t('dash.minimax.importHar') }}</button>
          <button type="button" class="btn btn-soft btn-sm" @click="openMinimaxAddModal">{{ t('dash.minimax.add') }}</button>
        </div>
      </div>
      <p class="px-4 pt-3 text-xs leading-5 text-slate-500">{{ t('dash.minimax.hint') }}</p>
      <div v-if="minimaxAccounts.length === 0" class="px-4 py-8 text-center text-sm text-slate-400">{{ t('dash.minimax.empty') }}</div>
      <div v-else class="grid gap-3 p-4 md:grid-cols-2 xl:grid-cols-3">
        <article v-for="account in minimaxAccounts" :key="account.id" class="rounded-xl border border-slate-200 bg-white px-3.5 py-3">
          <div class="flex items-center justify-between gap-2">
            <span class="min-w-0 truncate text-sm font-bold text-slate-900">{{ account.display_name }}</span>
            <span class="badge" :class="account.enabled ? 'badge-ok' : 'badge-bad'">{{ account.enabled ? t('dash.minimax.statusActive') : t('dash.minimax.statusDisabled') }}</span>
          </div>
          <div class="mt-1.5 truncate text-xs text-slate-400">{{ account.email || account.id }}</div>
          <div class="mt-1 text-xs text-slate-500">{{ t('dash.minimax.usage', { input: account.stats?.chat?.input || 0, output: account.stats?.chat?.output || 0 }) }}</div>
          <div class="mt-1 text-xs" :class="minimaxCheckedInToday(account) ? 'text-emerald-600' : 'text-amber-600'">{{ minimaxCheckedInToday(account) ? t('dash.minimax.checkinToday', { points: account.checkin?.lastPoints || 0 }) : t('dash.minimax.checkinPending') }}</div>
          <div class="mt-3 flex flex-wrap gap-2">
            <button type="button" class="btn btn-soft btn-sm flex-1" :disabled="!account.hasWebProfile" :title="account.hasWebProfile ? '' : t('dash.minimax.openWebDisabled')" @click="openMinimaxWebPage(account)">{{ t('dash.minimax.openWeb') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="toggleMinimaxAccount(account)">{{ account.enabled ? t('dash.minimax.disable') : t('dash.minimax.enable') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="resetMinimaxAccount(account)">{{ t('dash.acct.resetCooldown') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="probeMinimaxAccount(account)">{{ t('dash.acct.probe') }}</button>
            <button type="button" class="btn btn-danger btn-sm flex-1" @click="deleteMinimaxAccount(account)">{{ t('dash.minimax.delete') }}</button>
          </div>
          <div v-if="probeResults[account.id]" class="mt-2 rounded-xl border px-3 py-2 text-xs leading-5" :class="probeResults[account.id].available ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-700'">
            <div v-for="check in probeResults[account.id].checks || []" :key="check.name">{{ check.ok ? '✓' : '✗' }} {{ check.name }}: {{ check.detail }}</div>
          </div>
        </article>
      </div>
    </section>

    <!-- MiniMax 手动导入（登录被风控时的兜底：从自己浏览器的 DevTools 复制参数） -->
    <div v-if="showMinimaxAddModal" class="modal-mask" @click.self="closeMinimaxAddModal">
      <div class="modal-card max-w-lg">
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.minimax.addTitle') }}</h2>
        <p class="mt-1.5 whitespace-pre-line text-xs leading-5 text-slate-500">{{ t('dash.minimax.addHint') }}</p>
        <div class="mt-4 space-y-3.5">
          <div><label class="field-label">{{ t('dash.minimax.tokenLabel') }}</label><textarea v-model="minimaxNewAccount.token" rows="4" :placeholder="t('dash.minimax.tokenPlaceholder')" class="field font-mono text-xs"></textarea></div>
          <div class="grid grid-cols-2 gap-3">
            <div><label class="field-label">{{ t('dash.minimax.agentIdLabel') }}</label><input v-model="minimaxNewAccount.agentId" type="text" :placeholder="t('dash.minimax.agentIdPlaceholder')" class="field font-mono text-xs" /></div>
            <div><label class="field-label">{{ t('dash.minimax.uuidLabel') }}</label><input v-model="minimaxNewAccount.uuid" type="text" placeholder="UNIQUE_USER_ID" class="field font-mono text-xs" /></div>
            <div><label class="field-label">{{ t('dash.minimax.deviceIdLabel') }}</label><input v-model="minimaxNewAccount.deviceId" type="text" placeholder="tab_device_id" class="field font-mono text-xs" /></div>
            <div><label class="field-label">{{ t('dash.minimax.userIdLabel') }}</label><input v-model="minimaxNewAccount.userId" type="text" placeholder="user_id" class="field font-mono text-xs" /></div>
          </div>
        </div>
        <div class="mt-5 flex justify-end gap-2.5"><button type="button" class="btn btn-soft" @click="closeMinimaxAddModal">{{ t('dash.cancel') }}</button><button type="button" class="btn btn-primary" :disabled="!minimaxNewAccount.token.trim() || minimaxAdding" @click="addMinimaxAccount">{{ minimaxAdding ? t('dash.minimax.adding') : t('dash.minimax.add') }}</button></div>
      </div>
    </div>

    <!-- MiniMax HAR 导入（参考项目的标准绑定路径：自己浏览器发一条消息导出 HAR，全自动提取参数） -->
    <div v-if="showMinimaxHarModal" class="modal-mask" @click.self="closeMinimaxHarModal">
      <div class="modal-card max-w-lg">
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.minimax.harTitle') }}</h2>
        <p class="mt-1.5 whitespace-pre-line text-xs leading-5 text-slate-500">{{ t('dash.minimax.harHint') }}</p>
        <div class="mt-4 space-y-3.5">
          <div><label class="field-label">{{ t('dash.minimax.harFileLabel') }}</label><input type="file" accept=".har,.json,application/json" class="field" @change="onMinimaxHarFile" /></div>
          <div><label class="field-label">{{ t('dash.minimax.harPasteLabel') }}</label><textarea v-model="minimaxHarText" rows="6" :placeholder="t('dash.minimax.harPastePlaceholder')" class="field font-mono text-xs"></textarea></div>
        </div>
        <div class="mt-5 flex justify-end gap-2.5"><button type="button" class="btn btn-soft" @click="closeMinimaxHarModal">{{ t('dash.cancel') }}</button><button type="button" class="btn btn-primary" :disabled="!minimaxHarText.trim() || minimaxImporting" @click="importMinimaxHar">{{ minimaxImporting ? t('dash.minimax.importing') : t('dash.minimax.importHar') }}</button></div>
      </div>
    </div>

    <!-- MiniMax 浏览器绑定 -->
    <div v-if="showMinimaxBindingModal" class="modal-mask" @click.self="() => {}">
      <div class="modal-card max-w-md text-center">
        <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-orange-500 to-red-500 text-2xl font-black text-white">M</div>
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.minimax.bindTitle') }}</h2>
        <template v-if="minimaxBinding.state === 'waiting_login'"><div class="mx-auto mt-4 mb-2 h-10 w-10 animate-spin rounded-full border-4 border-orange-100 border-t-orange-500"></div><p class="mt-2 text-sm leading-6 text-slate-600">{{ t('dash.minimax.bindWaiting') }}</p><button type="button" class="btn btn-primary mt-4 w-full" @click="confirmMinimaxLogin">{{ t('dash.minimax.bindConfirm') }}</button><p class="mt-1 text-xs text-slate-400">{{ t('dash.minimax.bindTimeoutHint') }}</p><button type="button" class="btn btn-soft mt-3" @click="cancelMinimaxBinding">{{ t('dash.minimax.bindCancel') }}</button></template>
        <template v-else-if="minimaxBinding.state === 'success'"><p class="mt-3 text-4xl">✅</p><p class="mt-2 text-sm font-semibold text-emerald-700">{{ minimaxBinding.message }}</p><button type="button" class="btn btn-primary mt-5" @click="closeMinimaxBindingModal">{{ t('dash.close') }}</button></template>
        <template v-else><p class="mt-3 text-4xl">{{ minimaxBinding.state === 'timeout' ? '⏱️' : '❌' }}</p><p class="mt-2 text-sm text-slate-600">{{ minimaxBinding.message }}</p><button type="button" class="btn btn-primary mt-5" @click="startMinimaxBinding">{{ t('dash.minimax.bindRetry') }}</button><button type="button" class="btn btn-soft mt-2" @click="closeMinimaxBindingModal">{{ t('dash.close') }}</button></template>
      </div>
    </div>

    <!-- Kimi 账号（独立分区：与 Qwen / z.ai 账号池完全隔离） -->
    <section class="panel mb-4 mt-6 overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 px-4 py-3">
        <div class="flex items-center gap-2.5">
          <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 text-xs font-black text-white">K</span>
          <h2 id="channel-kimi" class="scroll-mt-4 text-sm font-bold text-slate-900">{{ t('dash.kimi.title') }}</h2>
          <span class="badge badge-info">{{ t('dash.kimi.availableCount', { n: kimiHealth.available, total: kimiHealth.total }) }}</span>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn btn-soft btn-sm" :disabled="kimiBinding.state === 'waiting_login'" @click="startKimiBinding">
            {{ kimiBinding.state === 'waiting_login' ? t('dash.kimi.bindingRunning') : t('dash.kimi.bindAccount') }}
          </button>
          <button type="button" class="btn btn-primary btn-sm" @click="openKimiAddModal">{{ t('dash.kimi.add') }}</button>
        </div>
      </div>
      <p class="px-4 pt-3 text-xs leading-5 text-slate-500">{{ t('dash.kimi.hint') }}</p>
      <div v-if="kimiAccounts.length === 0" class="px-4 py-8 text-center text-sm text-slate-400">{{ t('dash.kimi.empty') }}</div>
      <div v-else class="grid gap-3 p-4 md:grid-cols-2 xl:grid-cols-3">
        <article v-for="account in kimiAccounts" :key="account.id" class="rounded-xl border border-slate-200 bg-white px-3.5 py-3">
          <div class="flex items-center justify-between gap-2">
            <span class="min-w-0 truncate text-sm font-bold text-slate-900">{{ account.display_name }}</span>
            <span class="badge" :class="account.enabled ? 'badge-ok' : 'badge-bad'">{{ account.enabled ? t('dash.kimi.statusActive') : t('dash.kimi.statusDisabled') }}</span>
          </div>
          <div class="mt-1.5 truncate text-xs text-slate-400">{{ account.email || account.id }}</div>
          <div class="mt-1 text-xs text-slate-500">{{ t('dash.kimi.usage', { input: account.stats?.chat?.input || 0, output: account.stats?.chat?.output || 0 }) }}</div>
          <div class="mt-3 flex flex-wrap gap-2">
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="toggleKimiAccount(account)">{{ account.enabled ? t('dash.kimi.disable') : t('dash.kimi.enable') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="resetKimiAccount(account)">{{ t('dash.acct.resetCooldown') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="probeKimiAccount(account)">{{ t('dash.acct.probe') }}</button>
            <button type="button" class="btn btn-danger btn-sm flex-1" @click="deleteKimiAccount(account)">{{ t('dash.kimi.delete') }}</button>
          </div>
          <div v-if="probeResults[account.id]" class="mt-2 rounded-xl border px-3 py-2 text-xs leading-5" :class="probeResults[account.id].available ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-700'">
            <div v-for="check in probeResults[account.id].checks || []" :key="check.name">{{ check.ok ? '✓' : '✗' }} {{ check.name }}: {{ check.detail }}</div>
          </div>
        </article>
      </div>
    </section>

    <!-- Kimi refresh token 导入（保留兼容入口，不作为首选绑定方式） -->
    <div v-if="showKimiAddModal" class="modal-mask" @click.self="closeKimiAddModal">
      <div class="modal-card max-w-lg">
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.kimi.addTitle') }}</h2>
        <p class="mt-1.5 text-xs leading-5 text-slate-500">{{ t('dash.kimi.addHint') }}</p>
        <div class="mt-4 space-y-3.5">
          <div><label class="field-label">{{ t('dash.kimi.tokenLabel') }}</label><textarea v-model="kimiNewAccount.refreshToken" rows="4" :placeholder="t('dash.kimi.tokenPlaceholder')" class="field font-mono text-xs"></textarea></div>
          <div><label class="field-label">{{ t('dash.kimi.nameLabel') }}</label><input v-model="kimiNewAccount.displayName" type="text" :placeholder="t('dash.kimi.namePlaceholder')" class="field" /></div>
        </div>
        <div class="mt-5 flex justify-end gap-2.5"><button type="button" class="btn btn-soft" @click="closeKimiAddModal">{{ t('dash.cancel') }}</button><button type="button" class="btn btn-primary" :disabled="!kimiNewAccount.refreshToken.trim() || kimiAdding" @click="addKimiAccount">{{ kimiAdding ? t('dash.kimi.adding') : t('dash.kimi.add') }}</button></div>
      </div>
    </div>

    <!-- Kimi 浏览器绑定 -->
    <!-- qwen 账号「重新绑定」：为指定账号打开独立登录窗口，确认后原地替换凭据 -->
    <div v-if="showQwenRebindModal" class="modal-mask" @click.self="() => {}">
      <div class="modal-card max-w-md text-center">
        <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500 to-indigo-600 text-2xl font-black text-white">Q</div>
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.acct.rebindTitle') }}</h2>
        <p v-if="qwenRebindTarget" class="mt-1 text-xs text-slate-500">{{ qwenRebindTarget }}</p>
        <template v-if="qwenBinding.state === 'waiting_login'">
          <div class="mx-auto mt-4 mb-2 h-10 w-10 animate-spin rounded-full border-4 border-indigo-100 border-t-indigo-600"></div>
          <p class="mt-2 text-sm leading-6 text-slate-600">{{ t('dash.acct.rebindWaiting') }}</p>
          <button type="button" class="btn btn-primary mt-4 w-full" @click="confirmQwenRebind">{{ t('dash.acct.rebindConfirm') }}</button>
          <p class="mt-1 text-xs text-slate-400">{{ t('dash.acct.rebindTimeoutHint') }}</p>
          <button type="button" class="btn btn-soft mt-3" @click="cancelQwenRebind">{{ t('dash.acct.rebindCancel') }}</button>
        </template>
        <template v-else-if="qwenBinding.state === 'success'">
          <p class="mt-3 text-4xl">✅</p>
          <p class="mt-2 text-sm font-semibold text-emerald-700">{{ qwenBinding.message }}</p>
          <button type="button" class="btn btn-primary mt-5" @click="closeQwenRebindModal">{{ t('dash.close') }}</button>
        </template>
        <template v-else>
          <p class="mt-3 text-4xl">{{ qwenBinding.state === 'timeout' ? '⏱️' : qwenBinding.state === 'cancelled' ? '🚪' : '❌' }}</p>
          <p class="mt-2 text-sm text-slate-600">{{ qwenBinding.message }}</p>
          <button type="button" class="btn btn-primary mt-5" @click="startQwenRebind(qwenRebindTarget)">{{ t('dash.acct.rebindRetry') }}</button>
          <button type="button" class="btn btn-soft mt-2" @click="closeQwenRebindModal">{{ t('dash.close') }}</button>
        </template>
      </div>
    </div>

    <div v-if="showKimiBindingModal" class="modal-mask" @click.self="() => {}">
      <div class="modal-card max-w-md text-center">
        <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-600 text-2xl font-black text-white">K</div>
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.kimi.bindTitle') }}</h2>
        <template v-if="kimiBinding.state === 'waiting_login'"><div class="mx-auto mt-4 mb-2 h-10 w-10 animate-spin rounded-full border-4 border-indigo-100 border-t-indigo-600"></div><p class="mt-2 text-sm leading-6 text-slate-600">{{ t('dash.kimi.bindWaiting') }}</p><button type="button" class="btn btn-primary mt-4 w-full" @click="confirmKimiLogin">{{ t('dash.kimi.bindConfirm') }}</button><p class="mt-1 text-xs text-slate-400">{{ t('dash.kimi.bindTimeoutHint') }}</p><button type="button" class="btn btn-soft mt-3" @click="cancelKimiBinding">{{ t('dash.kimi.bindCancel') }}</button></template>
        <template v-else-if="kimiBinding.state === 'success'"><p class="mt-3 text-4xl">✅</p><p class="mt-2 text-sm font-semibold text-emerald-700">{{ kimiBinding.message }}</p><button type="button" class="btn btn-primary mt-5" @click="closeKimiBindingModal">{{ t('dash.close') }}</button></template>
        <template v-else><p class="mt-3 text-4xl">{{ kimiBinding.state === 'timeout' ? '⏱️' : '❌' }}</p><p class="mt-2 text-sm text-slate-600">{{ kimiBinding.message }}</p><button type="button" class="btn btn-primary mt-5" @click="startKimiBinding">{{ t('dash.kimi.bindRetry') }}</button><button type="button" class="btn btn-soft mt-2" @click="closeKimiBindingModal">{{ t('dash.close') }}</button></template>
      </div>
    </div>

    <!-- Z.AI 账号（独立分区：与 Qwen 账号池完全隔离） -->
    <section class="panel mb-4 mt-6 overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 px-4 py-3">
        <div class="flex items-center gap-2.5">
          <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 text-xs font-black text-white">Z</span>
          <h2 id="channel-zai" class="scroll-mt-4 text-sm font-bold text-slate-900">{{ t('dash.zai.title') }}</h2>
          <span v-if="zaiHealth.wafBlocked" class="badge badge-bad">{{ t('dash.zai.wafBlocked') }}</span>
          <span class="badge badge-info">{{ t('dash.zai.availableCount', { n: zaiHealth.available, total: zaiHealth.total }) }}</span>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn btn-soft btn-sm" :disabled="zaiRefreshingFe" @click="refreshZaiFeVersion">
            {{ zaiRefreshingFe ? t('dash.zai.refreshingFe') : t('dash.zai.refreshFe') }}
          </button>
          <button type="button" class="btn btn-soft btn-sm" :disabled="zaiBinding.state === 'waiting_login'" @click="startZaiBinding">
            {{ zaiBinding.state === 'waiting_login' ? t('dash.zai.bindingRunning') : t('dash.zai.bindAccount') }}
          </button>
          <button type="button" class="btn btn-primary btn-sm" @click="openZaiAddModal">{{ t('dash.zai.add') }}</button>
        </div>
      </div>
      <p class="px-4 pt-3 text-xs leading-5 text-slate-500">{{ t('dash.zai.hint') }}</p>

      <div v-if="zaiAccounts.length === 0" class="px-4 py-8 text-center text-sm text-slate-400">
        {{ t('dash.zai.empty') }}
      </div>
      <div v-else class="grid gap-3 p-4 md:grid-cols-2 xl:grid-cols-3">
        <article v-for="account in zaiAccounts" :key="account.email"
                 class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"
                 :class="account.status && !account.status.available ? 'opacity-80' : ''">
          <div class="flex items-center justify-between gap-2">
            <span class="min-w-0 truncate text-sm font-bold text-slate-900" :title="account.email">{{ account.displayName || account.email }}</span>
            <span class="badge shrink-0" :class="zaiStatusBadge(account)">
              {{ zaiStatusLabel(account) }}
            </span>
          </div>
          <div class="mt-1.5 truncate text-xs text-slate-400">{{ account.email }}</div>
          <div class="mt-1 text-xs text-slate-500">
            {{ t('dash.zai.expires') }}: {{ zaiFormatExpires(account.expires) }}
            <template v-if="account.stats?.chat"> · {{ t('dash.zai.usage', { input: account.stats.chat.input || 0, output: account.stats.chat.output || 0 }) }}</template>
          </div>
          <div class="mt-3 flex flex-wrap gap-2">
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="openZaiUpdateTokenModal(account)">{{ t('dash.zai.updateToken') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="toggleZaiAccount(account)">{{ account.enabled === false ? t('dash.acct.enable') : t('dash.acct.disable') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="resetZaiAccount(account.email)">{{ t('dash.acct.resetCooldown') }}</button>
            <button type="button" class="btn btn-soft btn-sm flex-1" @click="probeZaiAccount(account.email)">{{ t('dash.acct.probe') }}</button>
            <button type="button" class="btn btn-danger btn-sm flex-1" @click="deleteZaiAccount(account.email)">{{ t('dash.zai.delete') }}</button>
          </div>
          <div v-if="probeResults[account.email]" class="mt-2 rounded-xl border px-3 py-2 text-xs leading-5" :class="probeResults[account.email].available ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-700'">
            <div v-for="check in probeResults[account.email].checks || []" :key="check.name">{{ check.ok ? '✓' : '✗' }} {{ check.name }}: {{ check.detail }}</div>
          </div>
        </article>
      </div>
    </section>

    <!-- Z.AI 添加账号 -->
    <div v-if="showZaiAddModal" class="modal-mask" @click.self="closeZaiAddModal">
      <div class="modal-card max-w-lg">
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.zai.addTitle') }}</h2>
        <p class="mt-1.5 text-xs leading-5 text-slate-500">{{ t('dash.zai.addHint') }}</p>
        <div class="mt-4 space-y-3.5">
          <div>
            <label class="field-label">{{ t('dash.zai.tokenLabel') }}</label>
            <textarea v-model="zaiNewAccount.token" rows="4" :placeholder="t('dash.zai.tokenPlaceholder')" class="field font-mono text-xs"></textarea>
          </div>
          <div>
            <label class="field-label">{{ t('dash.zai.nameLabel') }}</label>
            <input v-model="zaiNewAccount.displayName" type="text" :placeholder="t('dash.zai.namePlaceholder')" class="field" />
          </div>
        </div>
        <div class="mt-5 flex justify-end gap-2.5">
          <button type="button" class="btn btn-soft" @click="closeZaiAddModal">{{ t('dash.cancel') }}</button>
          <button type="button" class="btn btn-primary" :disabled="!zaiNewAccount.token.trim() || zaiAdding" @click="addZaiAccount">
            {{ zaiAdding ? t('dash.zai.adding') : t('dash.zai.add') }}
          </button>
        </div>
      </div>
    </div>

    <!-- Z.AI 更新 token -->
    <div v-if="showZaiUpdateModal" class="modal-mask" @click.self="closeZaiUpdateModal">
      <div class="modal-card max-w-lg">
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.zai.updateTitle') }}</h2>
        <p class="mt-1.5 text-xs leading-5 text-slate-500">{{ zaiUpdateTarget?.email }}</p>
        <div class="mt-4">
          <label class="field-label">{{ t('dash.zai.tokenLabel') }}</label>
          <textarea v-model="zaiUpdateToken" rows="4" :placeholder="t('dash.zai.tokenPlaceholder')" class="field font-mono text-xs"></textarea>
        </div>
        <div class="mt-5 flex justify-end gap-2.5">
          <button type="button" class="btn btn-soft" @click="closeZaiUpdateModal">{{ t('dash.cancel') }}</button>
          <button type="button" class="btn btn-primary" :disabled="!zaiUpdateToken.trim() || zaiUpdating" @click="updateZaiToken">
            {{ zaiUpdating ? t('dash.zai.saving') : t('dash.save') }}
          </button>
        </div>
      </div>
    </div>

    <!-- Z.AI 浏览器绑定 -->
    <div v-if="showZaiBindingModal" class="modal-mask" @click.self="() => {}">
      <div class="modal-card max-w-md text-center">
        <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 text-2xl font-black text-white">Z</div>
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.zai.bindTitle') }}</h2>

        <template v-if="zaiBinding.state === 'waiting_login'">
          <div class="mx-auto mt-4 mb-2 h-10 w-10 animate-spin rounded-full border-4 border-emerald-100 border-t-emerald-600"></div>
          <p class="mt-2 text-sm leading-6 text-slate-600">{{ t('dash.zai.bindWaiting') }}</p>
          <p class="mt-1 text-xs text-slate-400">{{ t('dash.zai.bindTimeoutHint') }}</p>
          <div class="mt-3 flex justify-center gap-2.5">
            <button type="button" class="btn btn-soft" @click="cancelZaiBinding">{{ t('dash.zai.bindCancel') }}</button>
          </div>
        </template>

        <template v-else-if="zaiBinding.state === 'success'">
          <p class="mt-3 text-4xl">✅</p>
          <p class="mt-2 text-sm font-semibold text-emerald-700">{{ zaiBinding.message }}</p>
          <div class="mt-5 flex justify-center">
            <button type="button" class="btn btn-primary" @click="closeZaiBindingModal">{{ t('dash.close') }}</button>
          </div>
        </template>

        <template v-else-if="zaiBinding.state === 'timeout' || zaiBinding.state === 'cancelled' || zaiBinding.state === 'error'">
          <p class="mt-3 text-4xl">{{ zaiBinding.state === 'timeout' ? '⏱️' : zaiBinding.state === 'cancelled' ? '🚪' : '❌' }}</p>
          <p class="mt-2 text-sm text-slate-600">{{ zaiBinding.message }}</p>
          <div class="mt-5 flex justify-center gap-2.5">
            <button type="button" class="btn btn-primary" @click="startZaiBinding">{{ t('dash.zai.bindRetry') }}</button>
            <button type="button" class="btn btn-soft" @click="closeZaiBindingModal">{{ t('dash.close') }}</button>
          </div>
        </template>
      </div>
    </div>

    <!-- miora 账号（登录状态由本服务持有；绑定会打开专用浏览器窗口） -->
    <section class="panel mb-4 mt-6 overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/70 px-4 py-3">
        <div class="flex items-center gap-2.5">
          <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-cyan-600 text-xs font-black text-white">Mi</span>
          <h2 id="channel-miora" class="scroll-mt-4 text-sm font-bold text-slate-900">{{ t('dash.miora.title') }}</h2>
          <span class="badge badge-info">{{ mioraStatus.mode === 'bridge' ? t('dash.miora.modeBridge') : t('dash.miora.modeNative') }}</span>
          <span class="badge" :class="mioraStatus.reachable ? 'badge-ok' : 'badge-bad'">
            {{ mioraStatus.reachable ? t('dash.miora.bridgeOnline') : t('dash.miora.bridgeOffline') }}
          </span>
          <span class="badge" :class="mioraAuthState.has_token ? 'badge-ok' : 'badge-bad'">
            {{ mioraAuthState.has_token ? t('dash.miora.bound') : t('dash.miora.unbound') }}
          </span>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn btn-soft btn-sm" :disabled="mioraLoading" @click="loadMioraStatus">
            {{ mioraLoading ? t('dash.miora.refreshing') : t('dash.miora.refresh') }}
          </button>
          <button type="button" class="btn btn-primary btn-sm"
                  :disabled="!mioraStatus.reachable || mioraBindingPhase === 'running'"
                  @click="startMioraBinding">
            {{ mioraBindingPhase === 'running' ? t('dash.miora.bindingRunning') : t('dash.miora.bindAccount') }}
          </button>
        </div>
      </div>
      <p class="px-4 pt-3 text-xs leading-5 text-slate-500">{{ t('dash.miora.hint') }}</p>
      <p v-if="!mioraStatus.reachable" class="px-4 pt-1.5 text-xs leading-5 text-amber-600">{{ t('dash.miora.bridgeOfflineHint') }}</p>
      <div class="grid gap-3 p-4 md:grid-cols-3">
        <div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3">
          <div class="text-xs text-slate-400">{{ t('dash.miora.mode') }}</div>
          <div class="mt-1 truncate text-xs text-slate-700">{{ mioraStatus.mode === 'bridge' ? t('dash.miora.modeBridge') : t('dash.miora.modeNative') }}</div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3">
          <div class="text-xs text-slate-400">{{ t('dash.miora.savedAt') }}</div>
          <div class="mt-1 truncate text-xs text-slate-700" :title="mioraAuthState.saved_at || ''">{{ mioraFormatTime(mioraAuthState.saved_at) }}</div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3">
          <div class="text-xs text-slate-400">{{ t('dash.miora.credentials') }}</div>
          <div class="mt-1 text-xs text-slate-700">{{ t('dash.miora.cookieCount', { n: mioraAuthState.cookies || 0 }) }}</div>
        </div>
      </div>
    </section>

    <!-- miora 绑定（登录窗口由本服务打开，这里只展示进度） -->
    <div v-if="showMioraBindingModal" class="modal-mask" @click.self="() => {}">
      <div class="modal-card max-w-md text-center">
        <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500 to-cyan-600 text-xl font-black text-white">Mi</div>
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.miora.bindTitle') }}</h2>

        <template v-if="mioraBindingPhase === 'running'">
          <div class="mx-auto mt-4 mb-2 h-10 w-10 animate-spin rounded-full border-4 border-sky-100 border-t-sky-500"></div>
          <p class="mt-2 text-sm leading-6 text-slate-600">{{ mioraBinding.message || t('dash.miora.bindWaiting') }}</p>
          <p class="mt-1 text-xs text-slate-400">{{ t('dash.miora.bindTimeoutHint') }}</p>
          <button type="button" class="btn btn-soft mt-3" @click="cancelMioraBinding">{{ t('dash.miora.bindCancel') }}</button>
        </template>

        <template v-else-if="mioraBindingPhase === 'success'">
          <p class="mt-3 text-4xl">✅</p>
          <p class="mt-2 text-sm font-semibold text-emerald-700">{{ mioraBinding.message || t('dash.miora.bindSuccess') }}</p>
          <button type="button" class="btn btn-primary mt-5" @click="closeMioraBindingModal">{{ t('dash.close') }}</button>
        </template>

        <template v-else>
          <p class="mt-3 text-4xl">{{ mioraBinding.state === 'timeout' ? '⏱️' : '❌' }}</p>
          <p class="mt-2 text-sm text-slate-600">{{ mioraBinding.message || t('dash.miora.bindFailed') }}</p>
          <div class="mt-5 flex justify-center gap-2.5">
            <button type="button" class="btn btn-primary" @click="startMioraBinding">{{ t('dash.miora.bindRetry') }}</button>
            <button type="button" class="btn btn-soft" @click="closeMioraBindingModal">{{ t('dash.close') }}</button>
          </div>
        </template>
      </div>
    </div>

    <!-- 修改代理 -->
    <div v-if="showEditProxyModal" class="modal-mask" @click.self="closeEditProxyModal">
      <div class="modal-card max-w-md">
        <h2 class="text-lg font-bold text-slate-900">{{ t('dash.editProxyTitle') }}</h2>
        <p class="mt-1.5 text-xs leading-5 text-slate-500">{{ t('dash.editProxyHint') }}</p>
        <div class="mt-4 space-y-3.5">
          <div>
            <label class="field-label">Email</label>
            <div class="rounded-xl bg-slate-100 px-3.5 py-2.5 text-sm text-slate-700">{{ editProxy.email }}</div>
          </div>
          <div>
            <label class="field-label">{{ t('dash.proxyLabel') }}</label>
            <input v-model="editProxy.proxy" type="text" :placeholder="t('dash.proxyPlaceholder')" :disabled="isSavingProxy"
                   class="field" :class="editProxyValid ? '' : 'border-rose-400 focus:border-rose-500 focus:ring-rose-100'" />
            <p v-if="!editProxyValid" class="mt-1.5 text-xs font-semibold text-rose-600">{{ t('msg.proxyInvalid') }}</p>
          </div>
        </div>
        <div class="mt-5 flex justify-end gap-2.5">
          <button type="button" class="btn btn-soft" :disabled="isSavingProxy" @click="closeEditProxyModal">{{ t('dash.cancel') }}</button>
          <button type="button" class="btn btn-soft" :disabled="isSavingProxy" @click="clearProxy">{{ t('dash.clearProxy') }}</button>
          <button type="button" class="btn btn-primary" :disabled="isSavingProxy || !editProxyValid" @click="saveProxy">{{ t('dash.save') }}</button>
        </div>
      </div>
    </div>

  </AppShell>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import axios from 'axios'
import AppShell from '../components/AppShell.vue'
import StateBlock from '../components/StateBlock.vue'
import { useConfirm, useToast } from '../composables/useToast.js'
import { formatCompact as _formatCompact } from '../utils/format.js'

const { t } = useI18n()

// 顶部「更多操作」下拉
const moreOpen = ref(false)

const QWEN_REGISTER_URL = 'https://chat.qwen.ai/auth?mode=register'
const REGISTRATION_PENDING_KEY = 'qwenRegistrationPending'
const showRegistrationReturn = ref(false)

const showAddModal = ref(false)
const addMode = ref('single')
const newAccount = ref({
  email: '',
  password: '',
  proxy: ''
})
const showEditProxyModal = ref(false)
const editProxy = ref({ email: '', proxy: '' })
const isSavingProxy = ref(false)

// 与后端 src/utils/proxy-helper.js#PROXY_URL_REGEX 保持一致
const PROXY_URL_REGEX = /^(https?|socks5):\/\/[^\s]+$/i
// 直连哨兵：与后端 DIRECT_PROXY_SENTINELS 保持一致
const DIRECT_PROXY_SENTINELS = new Set(['direct', 'none', 'off'])
const isValidProxy = (value) => {
  if (!value) return true
  const trimmed = String(value).trim()
  if (!trimmed) return true
  // 直连哨兵：direct / none / off 表示绕过全局代理直连（国内服务建议）
  if (DIRECT_PROXY_SENTINELS.has(trimmed.toLowerCase())) return true
  return PROXY_URL_REGEX.test(trimmed)
}
const newAccountProxyValid = computed(() => isValidProxy(newAccount.value.proxy))
const editProxyValid = computed(() => isValidProxy(editProxy.value.proxy))

const batchAccounts = ref('')
const isBatchAdding = ref(false)
const batchTask = ref(null)
const batchTaskPollTimer = ref(null)
const batchTaskNotified = ref(false)

// 分页相关
const displayedTokens = ref([])
const currentPage = ref(1)
const pageSize = ref(10)
const totalItems = ref(0)
const totalPages = computed(() => Math.max(1, Math.ceil(totalItems.value / pageSize.value)))
const isLoading = ref(false)
const loadError = ref('')

// 多选相关
const selectedTokens = ref([])
const selectAll = ref(false)
const showDeleteAllConfirm = ref(false)

// 刷新相关
const isRefreshingAll = ref(false)
const isForceRefreshingAll = ref(false)
const refreshingTokens = ref([])
// 账号治理：在线探测结果与进行中状态
const probeResults = ref({})
const probingAccounts = ref([])
// Qwen keeper 凭据状态（email → { expiresInSeconds, browserRunning, ... }）
const keeperStatus = ref({})

// Per-account stats (Qwen2API-3wg.2)
const accountStats = ref({})
const statsInterval = ref(null)
const cliQuotaLimit = ref(2000)
const DEFAULT_STATS = Object.freeze({
  chat: { input: 0, output: 0 },
  cli: { calls: 0, input: 0, output: 0 }
})

const getAccountStats = (email) => accountStats.value[email]?.stats || DEFAULT_STATS
const getCliRequestNumber = (email) => accountStats.value[email]?.cliRequestNumber || 0
const getCliQuotaLimit = (email) => {
  const perAccountLimit = accountStats.value[email]?.cliQuotaLimit
  if (typeof perAccountLimit === 'number') return perAccountLimit
  return cliQuotaLimit.value
}
const getCliProgressPct = (email) => {
  const limit = getCliQuotaLimit(email)
  if (limit <= 0) return 0
  return Math.min(100, getCliRequestNumber(email) / limit * 100)
}
const getCliProgressColor = (email) => {
  const pct = getCliProgressPct(email)
  if (pct >= 80) return 'bg-red-500'
  if (pct >= 50) return 'bg-amber-500'
  return 'bg-emerald-500'
}

// Compact number formatting (Qwen2API-j7x): 415575 → '415к', 1500 → '1.5к', 1500000 → '1.5M'.
// Implementation moved to ../utils/format.js (shared with /statistics).
const formatCompact = (n) => _formatCompact(n, { unitK: t('dash.acct.unitK'), unitM: t('dash.acct.unitM') })

// CLI accordion (Qwen2API-ao2): свёрнут по умолчанию, состояние общее для всех карточек в localStorage.
const cliExpanded = ref(localStorage.getItem('cliExpanded') === '1')
const toggleCliExpanded = () => {
  cliExpanded.value = !cliExpanded.value
  localStorage.setItem('cliExpanded', cliExpanded.value ? '1' : '0')
}

// Per-account status indicator (Qwen2API-3wg.3)
const STATUS_EMOJI = Object.freeze({
  active: '🟢',
  warn: '🟡',
  cooldown: '🔴',
  token_invalid: '⛔',
  token_expiring: '🪫',
  cli_unsupported: '⚪',
  cli_disabled: '⚪',
  cli_pending: '🔵',
  disabled: '⏸️'
})
const nowTick = ref(Date.now())
let tickInterval = null
// Map<email, cooldownEndsAt> — refetch suppression per-account.
// Single global flag would block refetch for other accounts after first expiry.
const cooldownRefetched = new Map()

const getStatusKind = (email) => accountStats.value[email]?.status?.kind || 'active'
const getStatusEmoji = (email) => STATUS_EMOJI[getStatusKind(email)] || STATUS_EMOJI.active
const isOnCooldown = (email) => {
  const s = accountStats.value[email]?.status
  return s?.kind === 'cooldown' && typeof s?.cooldownEndsAt === 'number'
}

const formatAgo = (ms) => {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec} ${t('dash.acct.status.unitSec')}`
  return `${Math.floor(sec / 60)} ${t('dash.acct.status.unitMin')}`
}

const formatCountdown = (ms) => {
  const sec = Math.max(0, Math.floor(ms / 1000))
  const mm = String(Math.floor(sec / 60)).padStart(2, '0')
  const ss = String(sec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

const getCountdown = (email) => {
  const s = accountStats.value[email]?.status
  if (s?.kind !== 'cooldown' || typeof s?.cooldownEndsAt !== 'number') return ''
  return formatCountdown(s.cooldownEndsAt - nowTick.value)
}

const STATUS_TONE = Object.freeze({
  active: 'badge-ok',
  warn: 'badge-warn',
  cooldown: 'badge-bad',
  captcha: 'badge-bad',
  token_invalid: 'badge-bad',
  token_expiring: 'badge-warn',
  cli_unsupported: 'badge-muted',
  cli_disabled: 'badge-muted',
  cli_pending: 'badge-info',
  disabled: 'badge-muted'
})
const STATUS_DOT = Object.freeze({
  active: 'bg-emerald-500',
  warn: 'bg-amber-500',
  cooldown: 'bg-rose-500',
  captcha: 'bg-rose-500',
  token_invalid: 'bg-rose-500',
  token_expiring: 'bg-amber-500',
  cli_unsupported: 'bg-slate-400',
  cli_disabled: 'bg-slate-400',
  cli_pending: 'bg-indigo-500',
  disabled: 'bg-slate-400'
})
const statusTone = (email) => STATUS_TONE[getStatusKind(email)] || 'badge-muted'
const statusDot = (email) => STATUS_DOT[getStatusKind(email)] || 'bg-slate-400'
const statusLabel = (email) => t(`dash.statusText.${getStatusKind(email)}`)

// 概览卡片：按状态汇总全部账号
const availableModelCount = ref(0)
const loadModelSummary = async () => {
  try {
    const res = await axios.get('/models')
    const list = Array.isArray(res.data?.data) ? res.data.data : []
    availableModelCount.value = list.filter(item => item.available !== false).length
  } catch (_) {
    availableModelCount.value = 0
  }
}

// 活跃通道数：五个上游账号池任一非空即视为已接入
const activeChannelCount = computed(() => {
  let count = 0
  if (totalItems.value > 0) count += 1
  if (minimaxHealth.value.total > 0) count += 1
  if (kimiHealth.value.total > 0) count += 1
  if (zaiHealth.value.total > 0) count += 1
  if (mioraStatus.value.auth) count += 1
  return count
})

const overviewCards = computed(() => {
  const counts = { active: 0, warn: 0, cooldown: 0, token_expiring: 0 }
  for (const entry of Object.values(accountStats.value)) {
    const kind = entry?.status?.kind || 'active'
    // 风控验证（captcha）本质上也是一种冷却，并入同一张卡片统计
    if (kind === 'captcha') counts.cooldown += 1
    else if (kind in counts) counts[kind] += 1
  }
  return [
    { key: 'total', label: t('dash.overviewTotal'), value: totalItems.value, dot: 'bg-indigo-500' },
    { key: 'active', label: t('dash.overviewActive'), value: counts.active, dot: 'bg-emerald-500' },
    { key: 'warn', label: t('dash.overviewWarn'), value: counts.warn, dot: 'bg-amber-500' },
    { key: 'cooldown', label: t('dash.overviewCooldown'), value: counts.cooldown, dot: 'bg-rose-500' },
    { key: 'expiring', label: t('dash.overviewExpiring'), value: counts.token_expiring, dot: 'bg-amber-400' },
    { key: 'channels', label: t('dash.overviewChannels'), value: activeChannelCount.value, dot: 'bg-sky-500' },
    { key: 'models', label: t('dash.overviewModels'), value: availableModelCount.value, dot: 'bg-cyan-500' }
  ]
})

// 通道导航：定位到各通道账号分区
const channelNav = computed(() => [
  { id: 'channel-qwen', label: t('dash.channelQwen'), count: totalItems.value },
  { id: 'channel-kimi', label: t('dash.channelKimi'), count: kimiHealth.value.total },
  { id: 'channel-minimax', label: t('dash.channelMinimax'), count: minimaxHealth.value.total },
  { id: 'channel-zai', label: t('dash.channelZai'), count: zaiHealth.value.total },
  { id: 'channel-miora', label: t('dash.channelMiora'), count: mioraStatus.value.auth ? 1 : 0 }
])
const activeChannel = ref('channel-qwen')
const scrollToChannel = (id) => {
  activeChannel.value = id
  const target = document.getElementById(id)
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

const getStatusTooltip = (email) => {
  const entry = accountStats.value[email]
  const s = entry?.status
  const kind = s?.kind || 'active'
  if (kind === 'disabled') {
    return t('dash.acct.status.disabled')
  }
  if (kind === 'captcha' && typeof s?.securityChallengeUntil === 'number') {
    return t('dash.acct.status.captcha', { until: formatCountdown(s.securityChallengeUntil - nowTick.value) })
  }
  if (kind === 'cooldown' && typeof s?.cooldownEndsAt === 'number') {
    return t('dash.acct.status.cooldown', { until: formatCountdown(s.cooldownEndsAt - nowTick.value) })
  }
  if (kind === 'warn') {
    const ago = typeof s?.lastErrorAt === 'number' ? formatAgo(nowTick.value - s.lastErrorAt) : ''
    if (s?.lastErrorCode !== null && s?.lastErrorCode !== undefined && s?.lastErrorCode !== '') {
      return t('dash.acct.status.warn', { code: s.lastErrorCode, ago })
    }
    return t('dash.acct.status.warnNoCode', { ago })
  }
  if (kind === 'token_invalid') {
    return t('dash.acct.status.tokenInvalid')
  }
  if (kind === 'token_expiring') {
    return t('dash.acct.status.tokenExpiring')
  }
  if (kind === 'cli_unsupported') {
    return t('dash.acct.status.cliUnsupported')
  }
  if (kind === 'cli_disabled') {
    return t('dash.acct.status.cliDisabled')
  }
  if (kind === 'cli_pending') {
    return t('dash.acct.status.cliPending')
  }
  // 活跃但最近令牌自动刷新失败——提示用户关注
  const refresh = entry?.health?.lastTokenRefresh
  if (refresh && refresh.success === false && typeof refresh.at === 'number' && (nowTick.value - refresh.at) < 30 * 60 * 1000) {
    return t('dash.acct.status.refreshFailed', { ago: formatAgo(nowTick.value - refresh.at) })
  }
  return t('dash.acct.status.active')
}

const fetchAccountStats = async () => {
  try {
    const res = await axios.get('/api/accountStats', {
      headers: getAuthHeaders()
    })
    const map = {}
    for (const entry of res.data?.accounts || []) {
      if (entry?.email) map[entry.email] = entry
    }
    accountStats.value = map
    if (typeof res.data?.cliQuotaLimit === 'number') {
      cliQuotaLimit.value = res.data.cliQuotaLimit
    }
    // Drop suppression entries where account is no longer in cooldown OR
    // cooldownEndsAt changed (new cooldown cycle → must allow refetch again).
    for (const [email, cachedEndsAt] of cooldownRefetched) {
      const s = map[email]?.status
      const endsAt = s?.kind === 'captcha' ? s?.securityChallengeUntil : s?.cooldownEndsAt
      if ((s?.kind !== 'cooldown' && s?.kind !== 'captcha') || endsAt !== cachedEndsAt) {
        cooldownRefetched.delete(email)
      }
    }
  } catch (error) {
    console.error('fetchAccountStats error:', error)
  }
}

// Auto-refetch when any account's cooldown expires (per-account suppression via Map).
// Marks every expired-but-not-yet-refetched account in the suppression Map, then
// fires a single fetchAccountStats (one call refreshes status for all accounts).
// 同样适用于风控验证（captcha）冷却到期后的自动刷新。
watch([nowTick, accountStats], () => {
  const stats = accountStats.value
  let shouldRefetch = false
  for (const email of Object.keys(stats)) {
    const s = stats[email]?.status
    if (s?.kind !== 'cooldown' && s?.kind !== 'captcha') continue
    const endsAt = s?.kind === 'captcha' ? s?.securityChallengeUntil : s?.cooldownEndsAt
    if (typeof endsAt !== 'number') continue
    if (nowTick.value >= endsAt && cooldownRefetched.get(email) !== endsAt) {
      cooldownRefetched.set(email, endsAt)
      shouldRefetch = true
    }
  }
  if (shouldRefetch) fetchAccountStats()
})

// Toast / 确认框：统一走全局反馈层（AppToast / AppConfirm），不再自建
const { success: toastSuccess, warning: toastWarning, error: toastError, info: toastInfo } = useToast()
const { ask: askConfirm } = useConfirm()
const batchTaskStatusText = computed(() => {
  const status = batchTask.value?.status
  if (status === 'completed') return t('dash.statusCompleted')
  if (status === 'failed') return t('dash.statusFailed')
  if (status === 'running') return t('dash.statusRunning')
  if (status === 'pending') return t('dash.statusPending')
  return t('dash.statusNotStarted')
})
const batchTaskStatusClass = computed(() => {
  const status = batchTask.value?.status
  if (status === 'completed') return 'badge-ok'
  if (status === 'failed') return 'badge-bad'
  if (status === 'running') return 'badge-info'
  if (status === 'pending') return 'badge-warn'
  return 'badge-muted'
})
const batchTaskProgressStyle = computed(() => ({
  width: `${Math.max(0, Math.min(100, Number(batchTask.value?.progress || 0)))}%`
}))

const getAuthHeaders = () => ({
  'Authorization': localStorage.getItem('apiKey') || ''
})

const openAddAccount = () => {
  addMode.value = 'single'
  showAddModal.value = true
}

const openQwenRegistration = () => {
  localStorage.setItem(REGISTRATION_PENDING_KEY, '1')
  showRegistrationReturn.value = false
  const registrationWindow = window.open(QWEN_REGISTER_URL, '_blank', 'noopener,noreferrer')
  if (!registrationWindow) {
    showToast(t('dash.registerPopupBlocked'), 'error')
    return
  }
  showToast(t('dash.registerOpened'))
}

const handleRegistrationReturn = () => {
  if (localStorage.getItem(REGISTRATION_PENDING_KEY) === '1') {
    showRegistrationReturn.value = true
  }
}

const dismissRegistrationReturn = () => {
  localStorage.removeItem(REGISTRATION_PENDING_KEY)
  showRegistrationReturn.value = false
}

const continueAfterRegistration = () => {
  dismissRegistrationReturn()
  openAddAccount()
}

const clearBatchTaskPolling = () => {
  if (batchTaskPollTimer.value) {
    clearTimeout(batchTaskPollTimer.value)
    batchTaskPollTimer.value = null
  }
}

const resetBatchTaskState = (clearInput = false) => {
  clearBatchTaskPolling()
  batchTask.value = null
  batchTaskNotified.value = false
  isBatchAdding.value = false

  if (clearInput) {
    batchAccounts.value = ''
  }
}

const buildBatchTaskMessage = (task) => {
  let message = t('msg.batchComplete', { n: task.success })
  if (task.failed > 0) message += ', ' + t('msg.batchFailed', { n: task.failed })
  if (task.skipped > 0) message += ', ' + t('msg.batchSkipped', { n: task.skipped })
  if (task.invalid > 0) message += ', ' + t('msg.batchInvalid', { n: task.invalid })
  if (task.failedEmails?.length > 0) {
    message += '\n' + t('msg.failedAccounts') + ' ' + task.failedEmails.slice(0, 10).join(', ')
  }
  return message
}

const finalizeBatchTask = async (task) => {
  clearBatchTaskPolling()
  batchTask.value = task
  isBatchAdding.value = false

  if (task.success > 0) {
    await getTokens()
  }

  if (!batchTaskNotified.value) {
    batchTaskNotified.value = true
    showToast(
      buildBatchTaskMessage(task),
      task.failed > 0 || task.invalid > 0 ? 'warning' : 'success'
    )
  }
}

const pollBatchTask = async (taskId) => {
  clearBatchTaskPolling()

  try {
    const res = await axios.get(`/api/batchTasks/${taskId}`, {
      headers: getAuthHeaders()
    })

    batchTask.value = res.data

    if (res.data.status === 'completed' || res.data.status === 'failed') {
      await finalizeBatchTask(res.data)
      return
    }

    batchTaskPollTimer.value = setTimeout(() => {
      pollBatchTask(taskId)
    }, 800)
  } catch (error) {
    console.error('pollBatchTask error:', error)

    if (batchTask.value) {
      batchTask.value = {
        ...batchTask.value,
        message: t('msg.progressRetry')
      }
    }

    batchTaskPollTimer.value = setTimeout(() => {
      pollBatchTask(taskId)
    }, 1500)
  }
}

const closeAddModal = () => {
  showAddModal.value = false

  if (!isBatchAdding.value && addMode.value === 'batch' && batchTask.value?.status === 'completed') {
    resetBatchTaskState(batchTask.value.failed === 0 && batchTask.value.invalid === 0)
  }
}

const isSelected = (email) => {
  return selectedTokens.value.includes(email)
}

const toggleSelect = (email) => {
  const index = selectedTokens.value.indexOf(email)
  if (index === -1) {
    selectedTokens.value.push(email)
  } else {
    selectedTokens.value.splice(index, 1)
  }
  selectAll.value = selectedTokens.value.length === displayedTokens.value.length
}

const toggleSelectAll = () => {
  if (selectAll.value) {
    selectedTokens.value = displayedTokens.value.map(token => token.email)
  } else {
    selectedTokens.value = []
  }
}

const deleteSelected = async () => {
  if (selectedTokens.value.length === 0) return

  if (!(await askConfirm({
    title: t('dash.dangerTitle'),
    description: t('msg.deleteConfirm', { n: selectedTokens.value.length }),
    confirmText: t('dash.confirmDelete'),
    danger: true
  }))) return

  try {
    const deletePromises = selectedTokens.value.map(email =>
      axios.delete('/api/deleteAccount', {
        data: { email },
        headers: getAuthHeaders()
      })
    )

    await Promise.all(deletePromises)
    await getTokens()
    selectedTokens.value = []
    selectAll.value = false
    showToast(t('msg.deleteSuccess'))
  } catch (error) {
    console.error('deleteSelected error:', error)
    showToast(t('msg.deleteFailed') + error.message, 'error')
  }
}

const deleteAllAccounts = async () => {
  try {
    const res = await axios.get('/api/getAllAccounts', {
      params: { page: 1, pageSize: 10000 },
      headers: getAuthHeaders()
    })
    const allAccounts = res.data.data

    const deletePromises = allAccounts.map(token =>
      axios.delete('/api/deleteAccount', {
        data: { email: token.email },
        headers: getAuthHeaders()
      })
    )

    await Promise.all(deletePromises)
    showDeleteAllConfirm.value = false
    currentPage.value = 1
    await getTokens()
    selectedTokens.value = []
    selectAll.value = false
    showToast(t('msg.allDeleted'))
  } catch (error) {
    console.error('deleteAllAccounts error:', error)
    showToast(t('msg.allDeleteFailed') + error.message, 'error')
  }
}

const changePage = async (page) => {
  if (page >= 1 && page <= totalPages.value) {
    currentPage.value = page
    selectedTokens.value = []
    selectAll.value = false
    await getTokens()
  }
}

const changePageSize = async () => {
  currentPage.value = 1
  selectedTokens.value = []
  selectAll.value = false
  await getTokens()
}

const showToast = (message, type = 'success') => {
  if (type === 'error') return toastError(message)
  if (type === 'warning') return toastWarning(message)
  if (type === 'info') return toastInfo(message)
  return toastSuccess(message)
}

const copyToClipboard = async (text) => {
  try {
    await navigator.clipboard.writeText(text)
    showToast(t('dash.copiedToClipboard'))
  } catch (err) {
    console.error('copyToClipboard error:', err)
    showToast(t('msg.copyFailed'), 'error')
  }
}

const getTokens = async () => {
  isLoading.value = true
  try {
    const res = await axios.get('/api/getAllAccounts', {
      params: {
        page: currentPage.value,
        pageSize: pageSize.value
      },
      headers: getAuthHeaders()
    })

    displayedTokens.value = res.data.data
    totalItems.value = res.data.total

    if (currentPage.value > totalPages.value && totalPages.value > 0) {
      currentPage.value = 1
      await getTokens()
      return
    }

    selectedTokens.value = []
    selectAll.value = false

  } catch (error) {
    console.error('getTokens error:', error)
    loadError.value = t('msg.fetchFailed') + (error.response?.data?.error || error.message)
    showToast(t('msg.fetchFailed') + error.message, 'error')
  } finally {
    isLoading.value = false
  }
}

const addToken = async () => {
  try {
    const payload = {
      email: newAccount.value.email,
      password: newAccount.value.password,
      proxy: newAccount.value.proxy?.trim() || null
    }
    await axios.post('/api/setAccount', payload, {
      headers: getAuthHeaders()
    })
    closeAddModal()
    newAccount.value = { email: '', password: '', proxy: '' }
    await getTokens()
    showToast(t('msg.addSuccess'))
  } catch (error) {
    console.error('addToken error:', error)
    const detail = error.response?.data?.error || error.message
    showToast(t('msg.addFailed') + detail, 'error')
  }
}

const openEditProxy = (token) => {
  editProxy.value = { email: token.email, proxy: token.proxy || '' }
  showEditProxyModal.value = true
}

const closeEditProxyModal = () => {
  if (isSavingProxy.value) return
  showEditProxyModal.value = false
}

const clearProxy = () => {
  editProxy.value.proxy = ''
}

const saveProxy = async () => {
  if (isSavingProxy.value) return
  isSavingProxy.value = true
  try {
    await axios.post('/api/updateAccountProxy', {
      email: editProxy.value.email,
      proxy: editProxy.value.proxy.trim() || null
    }, {
      headers: getAuthHeaders()
    })
    showEditProxyModal.value = false
    await getTokens()
    showToast(t('msg.proxyUpdateSuccess'))
  } catch (error) {
    console.error('saveProxy error:', error)
    showToast(t('msg.proxyUpdateFailed') + error.message, 'error')
  } finally {
    isSavingProxy.value = false
  }
}

const addBatchTokens = async () => {
  if (isBatchAdding.value) return
  if (!batchAccounts.value.trim()) {
    showToast(t('msg.enterAccounts'), 'error')
    return
  }

  batchTaskNotified.value = false
  clearBatchTaskPolling()
  isBatchAdding.value = true

  try {
    const res = await axios.post('/api/setAccounts', {
      accounts: batchAccounts.value,
      async: true
    }, {
      headers: getAuthHeaders()
    })

    batchTask.value = res.data
    addMode.value = 'batch'
    showAddModal.value = true

    if (res.data.status === 'completed' || res.data.status === 'failed') {
      await finalizeBatchTask(res.data)
      return
    }

    pollBatchTask(res.data.taskId)
  } catch (error) {
    console.error('addBatchTokens error:', error)
    showToast(t('msg.batchAddFailed') + error.message, 'error')
    isBatchAdding.value = false
  }
}

const refreshToken = async (email) => {
  if (refreshingTokens.value.includes(email)) return

  refreshingTokens.value.push(email)

  try {
    await axios.post('/api/refreshAccount', { email }, {
      headers: getAuthHeaders()
    })

    await getTokens()
    showToast(t('msg.refreshSuccess', { email }))
  } catch (error) {
    console.error('refreshToken error:', error)
    showToast(t('msg.refreshFailed') + error.message, 'error')
  } finally {
    const index = refreshingTokens.value.indexOf(email)
    if (index > -1) {
      refreshingTokens.value.splice(index, 1)
    }
  }
}

// ===== 账号治理：启用/停用、解除冷却、在线探测（Qwen） =====
const toggleQwenAccount = async (token) => {
  try {
    const next = token.enabled === false
    await axios.post('/api/toggleAccount', { email: token.email, enabled: next }, { headers: getAuthHeaders() })
    await getTokens()
    showToast(next ? t('msg.accountEnabled') : t('msg.accountDisabled'))
  } catch (error) {
    showToast(t('msg.accountToggleFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const resetQwenAccount = async (email) => {
  try {
    await axios.post('/api/resetAccount', { email }, { headers: getAuthHeaders() })
    await fetchAccountStats()
    showToast(t('msg.accountResetSuccess'))
  } catch (error) {
    showToast(t('msg.accountResetFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const loadKeeperStatus = async () => {
  try {
    const res = await axios.get('/api/qwen/keeperStatus', { headers: getAuthHeaders() })
    const map = {}
    for (const item of res.data?.keepers || []) {
      if (item?.email) map[item.email] = item
    }
    keeperStatus.value = map
  } catch (error) {
    showToast(t('msg.keeperStatusFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const refreshKeeper = async (email) => {
  try {
    const res = await axios.post('/api/qwen/keeperRefresh', { email, force: true }, { headers: getAuthHeaders() })
    await loadKeeperStatus()
    showToast(res.data?.ok ? t('msg.keeperRefreshSuccess') : (res.data?.error || t('msg.keeperRefreshFailed')), res.data?.ok ? 'success' : 'warning')
  } catch (error) {
    showToast(t('msg.keeperRefreshFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const probeQwenAccount = async (email) => {
  if (probingAccounts.value.includes(email)) return
  probingAccounts.value.push(email)
  try {
    const res = await axios.post('/api/probeAccount', { email }, { headers: getAuthHeaders() })
    probeResults.value = { ...probeResults.value, [email]: res.data }
    showToast(res.data.available ? t('msg.probeOk') : t('msg.probeWarn'), res.data.available ? 'success' : 'warning')
  } catch (error) {
    showToast(t('msg.probeFailed') + (error.response?.data?.error || error.message), 'error')
  } finally {
    probingAccounts.value = probingAccounts.value.filter(item => item !== email)
  }
}

const refreshAllAccounts = async () => {
  if (isRefreshingAll.value) return

  if (!(await askConfirm({
    title: t('dash.refreshAll'),
    description: t('msg.refreshAllConfirm'),
    confirmText: t('common.confirm')
  }))) return

  isRefreshingAll.value = true

  try {
    const response = await axios.post('/api/refreshAllAccounts', {
      thresholdHours: 24
    }, {
      headers: getAuthHeaders()
    })

    await getTokens()
    showToast(t('msg.refreshAllComplete', { n: response.data.refreshedCount }))
  } catch (error) {
    console.error('refreshAllAccounts error:', error)
    showToast(t('msg.refreshAllFailed') + error.message, 'error')
  } finally {
    isRefreshingAll.value = false
  }
}

const forceRefreshAllAccounts = async () => {
  if (isForceRefreshingAll.value) return

  if (!(await askConfirm({
    title: t('dash.forceRefresh'),
    description: t('msg.forceRefreshAllConfirm'),
    confirmText: t('common.confirm')
  }))) return

  isForceRefreshingAll.value = true

  try {
    const response = await axios.post('/api/forceRefreshAllAccounts', {}, {
      headers: getAuthHeaders()
    })

    await getTokens()
    showToast(t('msg.forceRefreshAllComplete', { n: response.data.refreshedCount }))
  } catch (error) {
    console.error('forceRefreshAllAccounts error:', error)
    showToast(t('msg.forceRefreshAllFailed') + error.message, 'error')
  } finally {
    isForceRefreshingAll.value = false
  }
}

const deleteToken = async (email) => {
  if (!(await askConfirm({
    title: t('dash.deleteAccount'),
    description: t('msg.deleteAccountConfirm'),
    confirmText: t('dash.confirmDelete'),
    danger: true
  }))) return

  try {
    await axios.delete('/api/deleteAccount', {
      data: { email },
      headers: getAuthHeaders()
    })
    await getTokens()
    showToast(t('msg.deleteAccountSuccess'))
  } catch (error) {
    console.error('deleteToken error:', error)
    showToast(t('msg.deleteAccountFailed') + error.message, 'error')
  }
}

const exportAccounts = async () => {
  try {
    const res = await axios.get('/api/getAllAccounts', {
      params: { page: 1, pageSize: 10000 },
      headers: getAuthHeaders()
    })
    const allAccounts = res.data.data

    if (allAccounts.length === 0) {
      showToast(t('msg.exportEmpty'), 'error')
      return
    }

    const content = allAccounts.map(token => `${token.email}:${token.password}`).join('\n')

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })

    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'qwen_accounts.txt'
    document.body.appendChild(link)
    link.click()

    setTimeout(() => {
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
    }, 100)

    showToast(t('msg.exportSuccess'))
  } catch (error) {
    console.error('exportAccounts error:', error)
    showToast(t('msg.exportFailed') + error.message, 'error')
  }
}

// ===== MiniMax 账号（独立分区，与 Qwen / z.ai / Kimi 账号池互不干扰） =====
const minimaxAccounts = ref([])
const minimaxHealth = ref({ total: 0, available: 0 })
const showMinimaxBindingModal = ref(false)
const minimaxBinding = ref({ state: 'idle', message: '' })
let minimaxBindingPollTimer = null
const minimaxAuthHeaders = () => ({ Authorization: localStorage.getItem('apiKey') || '' })
const showMinimaxAddModal = ref(false)
const minimaxNewAccount = ref({ token: '', agentId: '', uuid: '', deviceId: '', userId: '' })
const minimaxAdding = ref(false)
const openMinimaxAddModal = () => { minimaxNewAccount.value = { token: '', agentId: '', uuid: '', deviceId: '', userId: '' }; showMinimaxAddModal.value = true }
const closeMinimaxAddModal = () => { showMinimaxAddModal.value = false }
const addMinimaxAccount = async () => {
  minimaxAdding.value = true
  try {
    const { token, agentId, uuid, deviceId, userId } = minimaxNewAccount.value
    const identity = { agentId: agentId.trim(), uuid: uuid.trim(), deviceId: deviceId.trim(), userId: Number(userId) || 0 }
    await axios.post('/api/minimax/addAccount', { token: token.trim(), identity }, { headers: minimaxAuthHeaders() })
    showToast(t('msg.minimax.addSuccess')); closeMinimaxAddModal(); await loadMinimaxAccounts()
  } catch (error) { showToast(t('msg.minimax.addFailed') + (error.response?.data?.error || error.message), 'error') } finally { minimaxAdding.value = false }
}
const showMinimaxHarModal = ref(false)
const minimaxHarText = ref('')
const minimaxImporting = ref(false)
const openMinimaxHarModal = () => { minimaxHarText.value = ''; showMinimaxHarModal.value = true }
const closeMinimaxHarModal = () => { showMinimaxHarModal.value = false }
const onMinimaxHarFile = event => {
  const file = event.target?.files?.[0]
  if (!file) return
  const reader = new FileReader()
  reader.onload = () => { minimaxHarText.value = String(reader.result || '') }
  reader.readAsText(file)
}
const importMinimaxHar = async () => {
  minimaxImporting.value = true
  try {
    const res = await axios.post('/api/minimax/importHar', { har: minimaxHarText.value }, { headers: minimaxAuthHeaders() })
    showToast(t('msg.minimax.addSuccess') + (res.data?.missing?.length ? '（' + t('msg.minimax.missingHint') + res.data.missing.join('、') + '）' : ''))
    closeMinimaxHarModal(); await loadMinimaxAccounts()
  } catch (error) { showToast(t('msg.minimax.addFailed') + (error.response?.data?.error || error.message), 'error') } finally { minimaxImporting.value = false }
}
const loadMinimaxAccounts = async () => { try { const res = await axios.get('/api/minimax/getAllAccounts', { headers: minimaxAuthHeaders() }); minimaxAccounts.value = res.data.accounts || res.data.data || []; minimaxHealth.value = { total: res.data.total || 0, available: res.data.available || 0 } } catch (error) { console.error('loadMinimaxAccounts error:', error) } }
const toggleMinimaxAccount = async account => { try { await axios.post('/api/minimax/toggleAccount', { id: account.id, enabled: !account.enabled }, { headers: minimaxAuthHeaders() }); await loadMinimaxAccounts() } catch (error) { showToast(error.response?.data?.error || error.message, 'error') } }
const resetMinimaxAccount = async account => { try { await axios.post('/api/minimax/resetAccount', { id: account.id }, { headers: minimaxAuthHeaders() }); await loadMinimaxAccounts(); showToast(t('msg.accountResetSuccess')) } catch (error) { showToast(t('msg.accountResetFailed') + (error.response?.data?.error || error.message), 'error') } }
const probeMinimaxAccount = async account => { try { const res = await axios.post('/api/minimax/probeAccount', { id: account.id }, { headers: minimaxAuthHeaders() }); probeResults.value = { ...probeResults.value, [account.id]: res.data }; showToast(res.data.available ? t('msg.probeOk') : t('msg.probeWarn'), res.data.available ? 'success' : 'warning') } catch (error) { showToast(t('msg.probeFailed') + (error.response?.data?.error || error.message), 'error') } }
const deleteMinimaxAccount = async account => { if (!(await askConfirm({ title: t('dash.minimax.delete'), description: t('msg.minimax.deleteConfirm'), confirmText: t('dash.confirmDelete'), danger: true }))) return; try { await axios.post('/api/minimax/deleteAccount', { id: account.id }, { headers: minimaxAuthHeaders() }); showToast(t('msg.minimax.deleteSuccess')); await loadMinimaxAccounts() } catch (error) { showToast(t('msg.minimax.deleteFailed') + (error.response?.data?.error || error.message), 'error') } }
const openMinimaxWebPage = async account => { try { const res = await axios.post('/api/minimax/openWeb', { id: account.id }, { headers: minimaxAuthHeaders() }); showToast(res.data?.message || t('msg.minimax.webOpened')) } catch (error) { showToast(t('msg.minimax.webOpenFailed') + (error.response?.data?.error || error.message), 'error') } }
const minimaxCheckedInToday = account => { if (!account.checkin?.lastDate) return false; const d = new Date(); const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; return account.checkin.lastDate === today }
const stopMinimaxBindingPolling = () => { if (minimaxBindingPollTimer) { clearInterval(minimaxBindingPollTimer); minimaxBindingPollTimer = null } }
const pollMinimaxBindingStatus = () => { stopMinimaxBindingPolling(); minimaxBindingPollTimer = setInterval(async () => { try { const res = await axios.get('/api/minimax/bindingStatus', { headers: minimaxAuthHeaders() }); minimaxBinding.value = res.data; if (res.data.state !== 'waiting_login' && res.data.state !== 'idle') { stopMinimaxBindingPolling(); if (res.data.state === 'success') { showToast(t('msg.minimax.bindSuccess')); await loadMinimaxAccounts() } } } catch (_) { stopMinimaxBindingPolling() } }, 2000) }
const startMinimaxBinding = async () => { try { const res = await axios.post('/api/minimax/startBinding', {}, { headers: minimaxAuthHeaders() }); minimaxBinding.value = { state: 'waiting_login', phase: res.data.phase, message: res.data.message }; showMinimaxBindingModal.value = true; pollMinimaxBindingStatus() } catch (error) { showToast(t('msg.minimax.bindStartFailed') + (error.response?.data?.error || error.message), 'error') } }
const confirmMinimaxLogin = async () => { try { await axios.post('/api/minimax/confirmBinding', {}, { headers: minimaxAuthHeaders() }) } catch (error) { showToast(error.response?.data?.error || error.message, 'error') } }
const cancelMinimaxBinding = async () => { try { await axios.post('/api/minimax/cancelBinding', {}, { headers: minimaxAuthHeaders() }); stopMinimaxBindingPolling(); minimaxBinding.value = { state: 'cancelled', message: t('dash.minimax.bindCancelled') } } catch (_) {} }
const closeMinimaxBindingModal = () => { stopMinimaxBindingPolling(); showMinimaxBindingModal.value = false }

// ===== Kimi 账号（独立分区，与 Qwen / z.ai 账号池互不干扰） =====
const kimiAccounts = ref([])
const kimiHealth = ref({ total: 0, available: 0 })
const showKimiAddModal = ref(false)
const kimiNewAccount = ref({ refreshToken: '', displayName: '' })
const kimiAdding = ref(false)
const showKimiBindingModal = ref(false)
const kimiBinding = ref({ state: 'idle', message: '' })
let kimiBindingPollTimer = null
const kimiAuthHeaders = () => ({ Authorization: localStorage.getItem('apiKey') || '' })
const loadKimiAccounts = async () => { try { const res = await axios.get('/api/kimi/getAllAccounts', { headers: kimiAuthHeaders() }); kimiAccounts.value = res.data.accounts || res.data.data || []; kimiHealth.value = { total: res.data.total || 0, available: res.data.available || 0 } } catch (error) { console.error('loadKimiAccounts error:', error) } }
const openKimiAddModal = () => { kimiNewAccount.value = { refreshToken: '', displayName: '' }; showKimiAddModal.value = true }
const closeKimiAddModal = () => { showKimiAddModal.value = false }
const addKimiAccount = async () => { kimiAdding.value = true; try { await axios.post('/api/kimi/addAccount', { refreshToken: kimiNewAccount.value.refreshToken.trim(), displayName: kimiNewAccount.value.displayName.trim() }, { headers: kimiAuthHeaders() }); showToast(t('msg.kimi.addSuccess')); closeKimiAddModal(); await loadKimiAccounts() } catch (error) { showToast(t('msg.kimi.addFailed') + (error.response?.data?.error || error.message), 'error') } finally { kimiAdding.value = false } }
const toggleKimiAccount = async account => { try { await axios.post('/api/kimi/toggleAccount', { id: account.id, enabled: !account.enabled }, { headers: kimiAuthHeaders() }); await loadKimiAccounts() } catch (error) { showToast(error.response?.data?.error || error.message, 'error') } }
const resetKimiAccount = async account => { try { await axios.post('/api/kimi/resetAccount', { id: account.id }, { headers: kimiAuthHeaders() }); await loadKimiAccounts(); showToast(t('msg.accountResetSuccess')) } catch (error) { showToast(t('msg.accountResetFailed') + (error.response?.data?.error || error.message), 'error') } }
const probeKimiAccount = async account => { try { const res = await axios.post('/api/kimi/probeAccount', { id: account.id }, { headers: kimiAuthHeaders() }); probeResults.value = { ...probeResults.value, [account.id]: res.data }; showToast(res.data.available ? t('msg.probeOk') : t('msg.probeWarn'), res.data.available ? 'success' : 'warning') } catch (error) { showToast(t('msg.probeFailed') + (error.response?.data?.error || error.message), 'error') } }
const deleteKimiAccount = async account => { if (!(await askConfirm({ title: t('dash.kimi.delete'), description: t('msg.kimi.deleteConfirm'), confirmText: t('dash.confirmDelete'), danger: true }))) return; try { await axios.post('/api/kimi/deleteAccount', { id: account.id }, { headers: kimiAuthHeaders() }); showToast(t('msg.kimi.deleteSuccess')); await loadKimiAccounts() } catch (error) { showToast(t('msg.kimi.deleteFailed') + (error.response?.data?.error || error.message), 'error') } }
const stopKimiBindingPolling = () => { if (kimiBindingPollTimer) { clearInterval(kimiBindingPollTimer); kimiBindingPollTimer = null } }
const pollKimiBindingStatus = () => { stopKimiBindingPolling(); kimiBindingPollTimer = setInterval(async () => { try { const res = await axios.get('/api/kimi/bindingStatus', { headers: kimiAuthHeaders() }); kimiBinding.value = res.data; if (res.data.state !== 'waiting_login' && res.data.state !== 'idle') { stopKimiBindingPolling(); if (res.data.state === 'success') { showToast(t('msg.kimi.bindSuccess')); await loadKimiAccounts() } } } catch (_) { stopKimiBindingPolling() } }, 2000) }
const startKimiBinding = async () => { try { const res = await axios.post('/api/kimi/startBinding', {}, { headers: kimiAuthHeaders() }); kimiBinding.value = { state: 'waiting_login', phase: res.data.phase, message: res.data.message }; showKimiBindingModal.value = true; pollKimiBindingStatus() } catch (error) { showToast(t('msg.kimi.bindStartFailed') + (error.response?.data?.error || error.message), 'error') } }
const confirmKimiLogin = async () => { try { await axios.post('/api/kimi/confirmBinding', {}, { headers: kimiAuthHeaders() }) } catch (error) { showToast(error.response?.data?.error || error.message, 'error') } }
const cancelKimiBinding = async () => { try { await axios.post('/api/kimi/cancelBinding', {}, { headers: kimiAuthHeaders() }); stopKimiBindingPolling(); kimiBinding.value = { state: 'cancelled', message: t('dash.kimi.bindCancelled') } } catch (_) {} }
const closeKimiBindingModal = () => { stopKimiBindingPolling(); showKimiBindingModal.value = false }

// ---- miora：登录状态由本服务持有；绑定会打开专用浏览器窗口 ----
const mioraStatus = ref({ mode: 'native', bridgeUrl: '', reachable: false, health: null, auth: null })
const mioraLoading = ref(false)
const showMioraBindingModal = ref(false)
const mioraBinding = ref({ state: 'idle', message: '' })
let mioraBindingPollTimer = null
const mioraAuthHeaders = () => ({ Authorization: localStorage.getItem('apiKey') || '' })
const mioraAuthState = computed(() => mioraStatus.value.auth?.state || {})
// 归一两种后端的绑定状态词表：native 用 waiting_login/success，bridge 用 running/ok
const mioraBindingPhase = computed(() => {
  const state = mioraBinding.value.state
  if (state === 'waiting_login' || state === 'running') return 'running'
  if (state === 'success' || state === 'ok') return 'success'
  if (state === 'idle') return 'idle'
  return 'failed'
})
const mioraFormatTime = value => {
  if (!value) return t('dash.miora.never')
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString('zh-CN')
}
const applyMioraAuth = auth => {
  if (!auth) return
  mioraBinding.value = { state: auth.status || 'idle', message: auth.message || '' }
}
const loadMioraStatus = async () => {
  mioraLoading.value = true
  try {
    const res = await axios.get('/api/miora/status', { headers: mioraAuthHeaders() })
    mioraStatus.value = res.data
    applyMioraAuth(res.data.auth)
  } catch (error) {
    mioraStatus.value = { mode: 'native', bridgeUrl: '', reachable: false, health: null, auth: null }
    console.error('loadMioraStatus error:', error)
  } finally {
    mioraLoading.value = false
  }
}
const stopMioraBindingPolling = () => { if (mioraBindingPollTimer) { clearInterval(mioraBindingPollTimer); mioraBindingPollTimer = null } }
const pollMioraBindingStatus = () => {
  stopMioraBindingPolling()
  mioraBindingPollTimer = setInterval(async () => {
    try {
      const res = await axios.get('/api/miora/status', { headers: mioraAuthHeaders() })
      mioraStatus.value = res.data
      const auth = res.data.auth || {}
      mioraBinding.value = { state: auth.status || 'idle', message: auth.message || '' }
      if (auth.status && !['running', 'waiting_login', 'idle'].includes(auth.status)) {
        stopMioraBindingPolling()
        if (auth.status === 'success' || auth.status === 'ok') showToast(t('msg.miora.bindSuccess'))
      }
    } catch (_) {
      stopMioraBindingPolling()
    }
  }, 2000)
}
const startMioraBinding = async () => {
  showMioraBindingModal.value = true
  mioraBinding.value = { state: 'running', message: '' }
  try {
    const res = await axios.post('/api/miora/bind', {}, { headers: mioraAuthHeaders() })
    applyMioraAuth(res.data)
    if (!res.data?.status || ['running', 'waiting_login'].includes(res.data.status)) pollMioraBindingStatus()
  } catch (error) {
    stopMioraBindingPolling()
    mioraBinding.value = { state: 'error', message: error.response?.data?.error || error.message }
  }
}
const cancelMioraBinding = async () => {
  stopMioraBindingPolling()
  try {
    await axios.post('/api/miora/bind/cancel', {}, { headers: mioraAuthHeaders() })
    mioraBinding.value = { state: 'cancelled', message: t('dash.miora.bindCancelled') }
  } catch (error) {
    mioraBinding.value = { state: 'error', message: error.response?.data?.error || error.message }
  } finally {
    loadMioraStatus()
  }
}
const closeMioraBindingModal = () => {
  stopMioraBindingPolling()
  showMioraBindingModal.value = false
  loadMioraStatus()
}

// ===== Z.AI 账号（独立分区，与 Qwen 账号池互不干扰） =====
const zaiAccounts = ref([])
const zaiHealth = ref({ total: 0, available: 0, wafBlocked: false })
const zaiLoading = ref(false)
const showZaiAddModal = ref(false)
const zaiNewAccount = ref({ token: '', displayName: '' })
const zaiAdding = ref(false)
const showZaiUpdateModal = ref(false)
const zaiUpdateTarget = ref(null)
const zaiUpdateToken = ref('')
const zaiUpdating = ref(false)
const zaiRefreshingFe = ref(false)

const zaiAuthHeaders = () => ({ 'Authorization': localStorage.getItem('apiKey') || '' })

const loadZaiAccounts = async () => {
  zaiLoading.value = true
  try {
    const res = await axios.get('/api/zai/getAllAccounts', { headers: zaiAuthHeaders() })
    zaiAccounts.value = res.data.data || []
    zaiHealth.value = {
      total: res.data.total || 0,
      available: res.data.available || 0,
      wafBlocked: !!res.data.wafBlocked
    }
  } catch (error) {
    console.error('loadZaiAccounts error:', error)
  } finally {
    zaiLoading.value = false
  }
}

const zaiFormatExpires = (expires) => {
  if (!expires) return t('dash.zai.unknown')
  const ms = expires > 1e12 ? expires : expires * 1000
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return t('dash.zai.unknown')
  const expired = date.getTime() < Date.now()
  const text = date.toLocaleString()
  return expired ? t('dash.zai.expired', { time: text }) : text
}

const zaiStatusBadge = (account) => {
  const status = account.status || {}
  if (account.enabled === false) return 'badge-muted'
  if (status.cooldownEndsAt && status.cooldownEndsAt > Date.now()) return 'badge-bad'
  if (status.lastErrorAt) return 'badge-bad'
  return 'badge-ok'
}

const zaiStatusLabel = (account) => {
  const status = account.status || {}
  if (account.enabled === false) return t('dash.acct.disabled')
  if (status.cooldownEndsAt && status.cooldownEndsAt > Date.now()) return t('dash.zai.statusCooldown')
  const typeText = {
    token_invalid: t('dash.zai.statusTokenInvalid'),
    captcha: t('dash.zai.statusCaptcha'),
    rate_limit: t('dash.zai.statusRateLimit'),
    transport: t('dash.zai.statusTransport'),
    http: t('dash.zai.statusError')
  }
  if (status.lastErrorAt && typeText[status.lastErrorType]) return typeText[status.lastErrorType]
  return t('dash.zai.statusActive')
}

const openZaiAddModal = () => {
  zaiNewAccount.value = { token: '', displayName: '' }
  showZaiAddModal.value = true
}
const closeZaiAddModal = () => { showZaiAddModal.value = false }

const addZaiAccount = async () => {
  zaiAdding.value = true
  try {
    await axios.post('/api/zai/setAccount', {
      token: zaiNewAccount.value.token.trim(),
      displayName: zaiNewAccount.value.displayName.trim()
    }, { headers: zaiAuthHeaders() })
    showToast(t('msg.zai.addSuccess'))
    closeZaiAddModal()
    await loadZaiAccounts()
  } catch (error) {
    console.error('addZaiAccount error:', error)
    showToast(t('msg.zai.addFailed') + (error.response?.data?.error || error.message), 'error')
  } finally {
    zaiAdding.value = false
  }
}

const openZaiUpdateTokenModal = (account) => {
  zaiUpdateTarget.value = account
  zaiUpdateToken.value = ''
  showZaiUpdateModal.value = true
}
const closeZaiUpdateModal = () => { showZaiUpdateModal.value = false }

const updateZaiToken = async () => {
  if (!zaiUpdateTarget.value) return
  zaiUpdating.value = true
  try {
    await axios.post('/api/zai/updateAccountToken', {
      email: zaiUpdateTarget.value.email,
      token: zaiUpdateToken.value.trim()
    }, { headers: zaiAuthHeaders() })
    showToast(t('msg.zai.updateSuccess'))
    closeZaiUpdateModal()
    await loadZaiAccounts()
  } catch (error) {
    console.error('updateZaiToken error:', error)
    showToast(t('msg.zai.updateFailed') + (error.response?.data?.error || error.message), 'error')
  } finally {
    zaiUpdating.value = false
  }
}

const toggleZaiAccount = async (account) => {
  try {
    await axios.post('/api/zai/toggleAccount', { email: account.email, enabled: account.enabled === false }, { headers: zaiAuthHeaders() })
    await loadZaiAccounts()
    showToast(account.enabled === false ? t('msg.accountEnabled') : t('msg.accountDisabled'))
  } catch (error) {
    showToast(t('msg.accountToggleFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const resetZaiAccount = async (email) => {
  try {
    await axios.post('/api/zai/resetAccount', { email }, { headers: zaiAuthHeaders() })
    await loadZaiAccounts()
    showToast(t('msg.accountResetSuccess'))
  } catch (error) {
    showToast(t('msg.accountResetFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const probeZaiAccount = async (email) => {
  try {
    const res = await axios.post('/api/zai/probeAccount', { email }, { headers: zaiAuthHeaders() })
    probeResults.value = { ...probeResults.value, [email]: res.data }
    showToast(res.data.available ? t('msg.probeOk') : t('msg.probeWarn'), res.data.available ? 'success' : 'warning')
  } catch (error) {
    showToast(t('msg.probeFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const deleteZaiAccount = async (email) => {
  if (!(await askConfirm({
    title: t('dash.zai.delete'),
    description: t('msg.zai.deleteConfirm'),
    confirmText: t('dash.confirmDelete'),
    danger: true
  }))) return
  try {
    await axios.delete('/api/zai/deleteAccount', {
      data: { email },
      headers: zaiAuthHeaders()
    })
    showToast(t('msg.zai.deleteSuccess'))
    await loadZaiAccounts()
  } catch (error) {
    console.error('deleteZaiAccount error:', error)
    showToast(t('msg.zai.deleteFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const refreshZaiFeVersion = async () => {
  zaiRefreshingFe.value = true
  try {
    const res = await axios.post('/api/zai/refreshFeVersion', {}, { headers: zaiAuthHeaders() })
    showToast(t('msg.zai.feUpdated') + res.data.feVersion)
    await loadZaiAccounts()
  } catch (error) {
    console.error('refreshZaiFeVersion error:', error)
    showToast(t('msg.zai.feUpdateFailed') + (error.response?.data?.error || error.message), 'error')
  } finally {
    zaiRefreshingFe.value = false
  }
}

// ===== Z.AI 官方 OAuth 绑定（服务端发起授权 → 用户在自己浏览器完成登录 → 自动入池） =====
const showZaiBindingModal = ref(false)
const zaiBinding = ref({ state: 'idle', message: '', boundEmail: null })
let zaiBindingPollTimer = null

const stopZaiBindingPolling = () => {
  if (zaiBindingPollTimer) {
    clearInterval(zaiBindingPollTimer)
    zaiBindingPollTimer = null
  }
}

const pollZaiBindingStatus = () => {
  stopZaiBindingPolling()
  stopKimiBindingPolling()
  zaiBindingPollTimer = setInterval(async () => {
    try {
      const res = await axios.get('/api/zai/zaiBindingStatus', { headers: zaiAuthHeaders() })
      zaiBinding.value = res.data
      const state = res.data.state
      if (state !== 'waiting_login' && state !== 'idle') {
        stopZaiBindingPolling()
        if (state === 'success') {
          showToast(t('msg.zai.bindSuccess'))
          await loadZaiAccounts()
        }
      }
    } catch (error) {
      console.error('pollZaiBindingStatus error:', error)
      stopZaiBindingPolling()
    }
  }, 2000)
}

const startZaiBinding = async () => {
  try {
    const res = await axios.post('/api/zai/startBinding', {}, { headers: zaiAuthHeaders() })
    // 阶段一：登录窗口由服务端以全新 profile 弹出（无调试接口，不影响手动过滑块）
    zaiBinding.value = { state: 'waiting_login', phase: res.data.phase || 'login', message: '' }
    showZaiBindingModal.value = true
    pollZaiBindingStatus()
  } catch (error) {
    console.error('startZaiBinding error:', error)
    showToast(t('msg.zai.bindStartFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const cancelZaiBinding = async () => {
  try {
    await axios.post('/api/zai/cancelBinding', {}, { headers: zaiAuthHeaders() })
    stopZaiBindingPolling()
    zaiBinding.value = { state: 'cancelled', message: '' }
  } catch (error) {
    console.error('cancelZaiBinding error:', error)
  }
}

const closeZaiBindingModal = () => {
  stopZaiBindingPolling()
  showZaiBindingModal.value = false
}

// —— qwen 账号「重新绑定」：按账号打开登录窗口，确认后原地替换该账号凭据 ——
const showQwenRebindModal = ref(false)
const qwenRebindTarget = ref('')
const qwenBinding = ref({ state: 'idle', message: '' })
let qwenBindingPollTimer = null

const stopQwenBindingPolling = () => {
  if (qwenBindingPollTimer) {
    clearInterval(qwenBindingPollTimer)
    qwenBindingPollTimer = null
  }
}

const pollQwenBindingStatus = () => {
  stopQwenBindingPolling()
  qwenBindingPollTimer = setInterval(async () => {
    try {
      const res = await axios.get('/api/qwen/bindingStatus', { headers: zaiAuthHeaders() })
      qwenBinding.value = res.data
      const state = res.data.state
      if (state !== 'waiting_login' && state !== 'idle') {
        stopQwenBindingPolling()
        if (state === 'success') {
          showToast(res.data.message || t('dash.acct.rebindSuccess'))
          await getTokens()
        }
      }
    } catch (error) {
      console.error('pollQwenBindingStatus error:', error)
      stopQwenBindingPolling()
    }
  }, 2000)
}

const startQwenRebind = async (email) => {
  if (!email) return
  try {
    const res = await axios.post('/api/qwen/startBinding', { email }, { headers: zaiAuthHeaders() })
    qwenRebindTarget.value = email
    qwenBinding.value = { state: 'waiting_login', message: res.data.message || '' }
    showQwenRebindModal.value = true
    pollQwenBindingStatus()
  } catch (error) {
    console.error('startQwenRebind error:', error)
    showToast(t('dash.acct.rebindStartFailed') + (error.response?.data?.error || error.message), 'error')
  }
}

const confirmQwenRebind = async () => {
  try {
    const res = await axios.post('/api/qwen/confirmBinding', {}, { headers: zaiAuthHeaders() })
    stopQwenBindingPolling()
    qwenBinding.value = { state: 'success', message: res.data.message || t('dash.acct.rebindSuccess') }
    await getTokens()
  } catch (error) {
    console.error('confirmQwenRebind error:', error)
    qwenBinding.value = { state: 'error', message: error.response?.data?.error || error.message }
  }
}

const cancelQwenRebind = async () => {
  try {
    await axios.post('/api/qwen/cancelBinding', {}, { headers: zaiAuthHeaders() })
  } catch (error) {
    console.error('cancelQwenRebind error:', error)
  }
  stopQwenBindingPolling()
  qwenBinding.value = { state: 'cancelled', message: t('dash.acct.rebindCancelled') }
}

const closeQwenRebindModal = () => {
  stopQwenBindingPolling()
  showQwenRebindModal.value = false
}

onMounted(() => {
  getTokens()
  fetchAccountStats()
  loadZaiAccounts()
  loadKimiAccounts()
  loadMinimaxAccounts()
  loadMioraStatus()
  loadModelSummary()
  statsInterval.value = setInterval(fetchAccountStats, 30000)
  // 1s tick drives countdown rerender and cooldown-expiry watcher.
  tickInterval = setInterval(() => { nowTick.value = Date.now() }, 1000)
  window.addEventListener('focus', handleRegistrationReturn)
})

onBeforeUnmount(() => {
  window.removeEventListener('focus', handleRegistrationReturn)
  clearBatchTaskPolling()
  stopZaiBindingPolling()
  stopMioraBindingPolling()
  stopQwenBindingPolling()
  if (statsInterval.value) {
    clearInterval(statsInterval.value)
    statsInterval.value = null
  }
  if (tickInterval) {
    clearInterval(tickInterval)
    tickInterval = null
  }
})
</script>

<style scoped>
.menu-item {
  @apply block w-full px-4 py-2.5 text-left text-sm font-semibold text-slate-700 transition-colors hover:bg-indigo-50 hover:text-indigo-700 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-transparent;
}

.menu-item-danger {
  @apply text-rose-600 hover:bg-rose-50 hover:text-rose-700;
}

/* 遮罩与弹窗卡片已统一到 src/style.css 的全局 .modal-mask / .modal-card
   （使用 CSS 变量，支持暗色主题与统一焦点协议），此处不再重复定义。 */

[data-theme="dark"] .menu-item { color: var(--text-strong); }
[data-theme="dark"] .menu-item:hover:not(:disabled) { background-color: var(--info-bg); color: var(--info-fg); }
[data-theme="dark"] .menu-item:disabled { color: var(--text-subtle); }
</style>
