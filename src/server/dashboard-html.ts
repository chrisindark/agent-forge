/**
 * Embedded HTML Dashboard for Agent Forge Studio (Milestone 6).
 */

export function renderStudioHtml(): string {
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Agent Forge Studio — Control Plane & Observability</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          colors: {
            brand: {
              50: '#f0fdf4',
              500: '#22c55e',
              600: '#16a34a',
              700: '#15803d',
            }
          }
        }
      }
    }
  </script>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap');
    body { font-family: 'Inter', system-ui, -apple-system, sans-serif; }
    code, pre { font-family: 'JetBrains Mono', monospace; }

    /* Modern modal dialog rules per modern web guidance (dialog) */
    dialog:modal {
      overscroll-behavior: contain;
    }
    dialog::backdrop {
      overflow: hidden;
      overscroll-behavior: contain;
      background: rgba(15, 23, 42, 0.75);
      backdrop-filter: blur(4px);
    }
    .table-wrapper {
      max-inline-size: 100%;
      overflow-x: auto;
    }

    /* Offline fallback styling if CDN fails to load */
    .dark { background-color: #020617; color: #f8fafc; }
  </style>
</head>
<body class="bg-slate-950 text-slate-100 min-h-screen flex flex-col">

  <!-- Navigation Bar -->
  <header class="border-b border-slate-800 bg-slate-900/80 backdrop-blur sticky top-0 z-50 px-6 py-3.5 flex items-center justify-between">
    <div class="flex items-center space-x-4">
      <div class="flex items-center space-x-2.5">
        <div class="w-8 h-8 rounded-lg bg-emerald-600 flex items-center justify-center font-bold text-white shadow-lg shadow-emerald-500/20">
          AF
        </div>
        <span class="font-bold text-lg tracking-tight bg-gradient-to-r from-white to-slate-400 bg-clip-text text-transparent">
          Agent Forge Studio
        </span>
        <span class="text-xs bg-slate-800 text-slate-400 px-2 py-0.5 rounded-full font-mono">v0.1.0</span>
      </div>

      <nav class="flex space-x-1 pl-6">
        <button id="tab-triage-btn" onclick="switchTab('triage')" class="px-3.5 py-1.5 text-sm font-medium rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 transition">
          Inbox Triage & Review
        </button>
        <button id="tab-observability-btn" onclick="switchTab('observability')" class="px-3.5 py-1.5 text-sm font-medium rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 transition">
          Observability & Traces
        </button>
      </nav>
    </div>

    <!-- System Status Badges -->
    <div class="flex items-center flex-wrap gap-2.5 text-xs">
      <div id="status-gmail" class="flex items-center space-x-1.5 bg-slate-800/80 border border-slate-700/60 px-2.5 py-1 rounded-md text-slate-300">
        <span id="gmail-dot" class="w-2 h-2 rounded-full bg-emerald-400"></span>
        <span class="font-mono text-slate-400">Account:</span>
        <span id="gmail-status" class="font-semibold text-emerald-300">Checking...</span>
      </div>
      <div id="status-model" class="flex items-center space-x-1.5 bg-slate-800/80 border border-slate-700/60 px-2.5 py-1 rounded-md text-slate-300">
        <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
        <span class="font-mono text-slate-400">Model:</span>
        <span id="model-name" class="font-semibold text-slate-200">Loading...</span>
      </div>
      <div id="status-gateway" class="flex items-center space-x-1.5 bg-slate-800/80 border border-slate-700/60 px-2.5 py-1 rounded-md text-slate-300">
        <span id="gateway-dot" class="w-2 h-2 rounded-full bg-emerald-400"></span>
        <span class="font-mono text-slate-400">Echo Gate:</span>
        <span id="gateway-status" class="font-semibold text-slate-200">Checking...</span>
      </div>
    </div>
  </header>

  <!-- Main Content Area -->
  <main class="flex-1 max-w-7xl w-full mx-auto p-6 space-y-6">

    <!-- TAB 1: INBOX TRIAGE -->
    <div id="tab-triage" class="space-y-6">

      <!-- Active Gmail Account Switcher Bar -->
      <div class="bg-slate-900 border border-emerald-500/30 rounded-xl p-4 shadow-xl flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div class="flex items-center space-x-3 min-w-0">
          <div id="active-account-indicator" class="w-9 h-9 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
            <svg aria-hidden="true" class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"></path></svg>
          </div>
          <div class="min-w-0">
            <div class="text-[11px] uppercase tracking-wider text-slate-400 font-semibold flex items-center gap-2">
              <span>Running Classifier On Email Account</span>
              <span id="active-account-id-badge" class="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px] lowercase">personal</span>
              <span id="active-account-auth-badge" class="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-mono text-[10px]">Connected</span>
            </div>
            <div id="active-account-email" class="text-base font-bold text-white truncate mt-0.5">
              Checking active mailbox...
            </div>
          </div>
        </div>

        <div class="flex items-center flex-wrap gap-2.5 shrink-0">
          <label for="tenant-select" class="text-xs font-medium text-slate-400">Switch Account:</label>
          <select id="tenant-select" onchange="onTenantChange()" class="bg-slate-950 border border-slate-700 text-xs rounded-lg px-3 py-2 font-mono text-emerald-300 focus:outline-none focus:border-emerald-500 min-w-[220px]">
            <option value="personal">personal</option>
          </select>
          <button type="button" id="btn-add-account" onclick="openAddAccountDialog()" class="bg-emerald-600/15 hover:bg-emerald-600/25 text-emerald-300 border border-emerald-500/30 font-medium px-3 py-2 rounded-lg text-xs transition flex items-center space-x-1.5">
            <span>+ Add Email Account</span>
          </button>
          <button type="button" id="btn-remove-account" onclick="removeSelectedAccount()" class="hidden bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/20 font-medium px-2.5 py-2 rounded-lg text-xs transition" title="Disconnect selected account">
            Disconnect
          </button>
        </div>
      </div>

      <!-- Action & Trigger Card -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-xl">
        <div class="flex items-center justify-between pb-4 border-b border-slate-800/80 mb-4">
          <div>
            <h2 class="text-base font-semibold text-white flex items-center space-x-2">
              <span>Execute Mailbox Triage Batch</span>
              <span id="provider-badge" class="text-xs bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 px-2 py-0.5 rounded">LLM Powered</span>
            </h2>
            <p class="text-xs text-slate-400 mt-0.5">Categorize emails, calculate proposed labels, and evaluate inbox retention safely.</p>
          </div>
          <div class="text-xs text-slate-400 font-mono">
            Target: <span id="triage-target-account" class="text-emerald-400 font-semibold">personal</span>
          </div>
        </div>

        <form id="cleanup-form" onsubmit="triggerCleanup(event)" class="grid grid-cols-1 md:grid-cols-5 gap-3.5 items-end">
          <div>
            <label for="form-batch-size" class="block text-xs font-medium text-slate-400 mb-1">Batch Size (Page)</label>
            <input type="number" id="form-batch-size" value="10" min="1" max="50" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500">
          </div>
          <div>
            <label for="form-limit" class="block text-xs font-medium text-slate-400 mb-1">Max Total Emails</label>
            <input type="number" id="form-limit" value="10" min="1" max="500" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500">
          </div>
          <div class="md:col-span-1">
            <label for="form-query" class="block text-xs font-medium text-slate-400 mb-1">Search Filter</label>
            <input type="text" id="form-query" value="label:INBOX" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-emerald-500">
          </div>
          <div>
            <label for="form-mode" class="block text-xs font-medium text-slate-400 mb-1">Execution Mode</label>
            <select id="form-mode" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-emerald-400 font-semibold focus:outline-none focus:border-emerald-500">
              <option value="dry-run">DRY-RUN (Safe Preview)</option>
              <option value="apply">APPLY (Attach Labels)</option>
            </select>
          </div>
          <div>
            <button type="submit" id="btn-run" class="w-full bg-emerald-600 hover:bg-emerald-500 text-white font-medium px-4 py-2 rounded-lg text-xs shadow-md shadow-emerald-600/20 transition flex items-center justify-center space-x-2">
              <span id="btn-run-text">Start Triage Run</span>
              <div id="btn-spinner" class="hidden w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
            </button>
          </div>
          <div class="md:col-span-5 flex items-center space-x-2 pt-1 text-xs text-slate-300">
            <label class="flex items-center space-x-2 cursor-pointer select-none">
              <input type="checkbox" id="form-archive" class="rounded bg-slate-950 border-slate-800 text-emerald-500 focus:ring-emerald-500">
              <span>Archive Safe Non-Actionable Candidates (removes <code class="text-amber-400 font-mono">INBOX</code> label for verified newsletters, receipts & notifications when in Apply mode)</span>
            </label>
          </div>
        </form>

        <!-- Unconfigured Gmail Notice (hidden by default) -->
        <div id="gmail-notice" class="hidden mt-3 p-3 bg-amber-500/10 border border-amber-500/20 rounded-lg text-xs text-amber-300 flex items-center justify-between gap-3">
          <div class="flex items-center space-x-2">
            <span>⚠️</span>
            <span id="gmail-notice-text">Gmail OAuth credentials are not configured for the selected account. Connect it via Google OAuth or run <code class="text-amber-200 font-mono">npm run auth:gmail</code>.</span>
          </div>
          <button type="button" onclick="openAddAccountDialog()" class="shrink-0 px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-400/30 font-medium transition">Connect Account</button>
        </div>

        <!-- Live Progress Banner (hidden by default) -->
        <div id="progress-container" class="hidden mt-4 pt-4 border-t border-slate-800/60">
          <div class="flex items-center justify-between text-xs text-slate-300 mb-1.5">
            <span id="progress-status" class="font-medium text-emerald-400">Initializing run...</span>
            <span id="progress-counts" class="font-mono text-slate-400">Scanned: 0 | Processed: 0</span>
          </div>
          <div class="w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
            <div id="progress-bar" class="bg-emerald-500 h-1.5 rounded-full transition-all duration-300 w-0"></div>
          </div>
        </div>
      </div>

      <!-- Autonomous Scheduler Control Plane Card (M6 / P2) -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-xl">
        <div class="flex items-center justify-between pb-3 border-b border-slate-800/80 mb-3 flex-wrap gap-2">
          <div class="flex items-center space-x-3">
            <h3 class="text-sm font-semibold text-white">Autonomous Background Scheduler</h3>
            <span id="scheduler-badge" class="px-2 py-0.5 rounded text-[11px] font-mono border bg-slate-800 text-slate-400 border-slate-700">INACTIVE</span>
            <span class="text-xs text-slate-400 font-mono">Account: <span id="scheduler-account-label" class="text-emerald-400">personal</span></span>
          </div>
          <div id="scheduler-next-run" class="text-xs text-slate-400 font-mono">Next run: —</div>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-6 gap-3.5 items-end text-xs">
          <div>
            <div class="flex items-center justify-between mb-1">
              <label for="sched-cron" class="block font-medium text-slate-400">Cron (overrides interval)</label>
              <button type="button" onclick="previewCron()" class="text-[11px] text-emerald-400 hover:text-emerald-300 font-medium">Preview</button>
            </div>
            <input type="text" id="sched-cron" placeholder="0 8 * * 1-5" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono focus:outline-none focus:border-emerald-500">
          </div>
          <div>
            <label for="sched-interval" class="block font-medium text-slate-400 mb-1">Interval (Minutes)</label>
            <select id="sched-interval" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500">
              <option value="5">Every 5 minutes</option>
              <option value="15" selected>Every 15 minutes</option>
              <option value="30">Every 30 minutes</option>
              <option value="60">Every 1 hour</option>
            </select>
          </div>
          <div>
            <label for="sched-mode" class="block font-medium text-slate-400 mb-1">Run Mode</label>
            <select id="sched-mode" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500">
              <option value="dry-run">DRY-RUN (Review Queue)</option>
              <option value="apply">APPLY (Autonomous)</option>
            </select>
          </div>
          <div>
            <label for="sched-batch" class="block font-medium text-slate-400 mb-1">Max Emails/Run</label>
            <input type="number" id="sched-batch" value="20" min="5" max="100" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500">
          </div>
          <div class="flex items-center pb-2">
            <label class="flex items-center space-x-2 cursor-pointer select-none text-slate-300">
              <input type="checkbox" id="sched-archive" class="rounded bg-slate-950 border-slate-800 text-emerald-500 focus:ring-emerald-500">
              <span>Auto-Archive</span>
            </label>
          </div>
          <div>
            <button type="button" id="btn-scheduler-toggle" onclick="toggleScheduler()" class="w-full bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium px-4 py-2 rounded-lg text-xs border border-slate-700 transition">
              Start Scheduler
            </button>
          </div>
        </div>
        <div id="cron-preview" class="hidden mt-2 text-[11px] font-mono text-slate-400"></div>
      </div>

      <!-- Overview Stats Cards -->
      <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Total Triaged</div>
          <div id="stat-total" class="text-2xl font-bold text-white mt-1">0</div>
          <div class="text-[11px] text-slate-500 mt-0.5">Recorded in SQLite</div>
        </div>
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Kept in Inbox</div>
          <div id="stat-inbox" class="text-2xl font-bold text-emerald-400 mt-1">0</div>
          <div class="text-[11px] text-slate-500 mt-0.5">Actionable or important</div>
        </div>
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Archive Candidates</div>
          <div id="stat-archive" class="text-2xl font-bold text-amber-400 mt-1">0</div>
          <div class="text-[11px] text-slate-500 mt-0.5">Informational / Notifications</div>
        </div>
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Action Required</div>
          <div id="stat-action" class="text-2xl font-bold text-rose-400 mt-1">0</div>
          <div class="text-[11px] text-slate-500 mt-0.5">Needs user reply / decision</div>
        </div>
      </div>

      <!-- Category Filter Pills -->
      <div id="category-chips" class="flex flex-wrap gap-2 items-center">
        <span class="text-xs text-slate-400 mr-1">Categories:</span>
        <button onclick="filterCategory('')" class="category-chip active text-xs px-2.5 py-1 rounded-full bg-slate-800 text-slate-200 border border-slate-700">All</button>
      </div>

      <!-- Triage Results Table -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
        <div class="p-4 border-b border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div class="flex items-center flex-wrap gap-2">
            <h3 id="triage-table-heading" class="font-semibold text-sm text-white">Triaged Emails Review</h3>
            <span id="triage-account-badge" class="text-xs bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 px-2 py-0.5 rounded font-mono">personal</span>
            <span id="record-count-badge" class="text-xs bg-slate-800 text-slate-400 px-2 py-0.5 rounded font-mono">0 records</span>
          </div>

          <div class="flex items-center space-x-2">
            <input type="text" id="search-input" oninput="debounceSearch()" placeholder="Search subject or sender..." class="bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white placeholder-slate-500 w-64 focus:outline-none focus:border-emerald-500" aria-label="Search subject or sender">
            <button onclick="loadTriageData()" class="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition" title="Refresh" aria-label="Refresh triage records">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
            </button>
          </div>
        </div>

        <div tabindex="0" role="region" aria-labelledby="triage-table-heading" class="table-wrapper">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-950/60 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800 font-semibold">
              <tr>
                <th scope="col" class="px-4 py-3">Sender &amp; Date</th>
                <th scope="col" class="px-4 py-3">Subject &amp; Snippet</th>
                <th scope="col" class="px-4 py-3">Category</th>
                <th scope="col" class="px-4 py-3">Proposed Labels</th>
                <th scope="col" class="px-4 py-3">Inbox Decision</th>
                <th scope="col" class="px-4 py-3">Policy Reason &amp; Actions</th>
              </tr>
            </thead>
            <tbody id="triage-table-body" class="divide-y divide-slate-800/60 text-slate-300">
              <tr>
                <td colspan="6" class="px-4 py-8 text-center text-slate-500">Loading triaged emails...</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Triage Pagination Footer -->
        <div id="triage-pagination" class="px-4 py-3 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400 bg-slate-950/40">
          <div id="triage-page-info">Showing 0 to 0 of 0 records</div>
          <div class="flex items-center space-x-2">
            <button id="btn-triage-prev" onclick="prevTriagePage()" disabled class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition">Previous</button>
            <span id="triage-page-current" class="font-mono text-emerald-400 font-semibold px-2">Page 1</span>
            <button id="btn-triage-next" onclick="nextTriagePage()" disabled class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition">Next</button>
          </div>
        </div>
      </div>
    </div>

    <!-- TAB 2: OBSERVABILITY & RUNS -->
    <div id="tab-observability" class="space-y-6 hidden">
      <!-- Runs Summary -->
      <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Total Runs</div>
          <div id="stat-runs-total" class="text-2xl font-bold text-white mt-1">0</div>
        </div>
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Success Rate</div>
          <div id="stat-runs-rate" class="text-2xl font-bold text-emerald-400 mt-1">100%</div>
        </div>
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Average Latency</div>
          <div id="stat-runs-latency" class="text-2xl font-bold text-slate-200 mt-1">0s</div>
        </div>
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-400 font-medium">Total Token Spend</div>
          <div id="stat-runs-tokens" class="text-2xl font-bold text-emerald-400 mt-1">0 ($0.00)</div>
        </div>
      </div>

      <!-- Runs Table -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
        <div class="p-4 border-b border-slate-800 flex items-center justify-between">
          <div class="flex items-center space-x-2">
            <h3 id="traces-table-heading" class="font-semibold text-sm text-white">Agent Execution Traces</h3>
            <span class="text-xs text-slate-500 font-mono">(click a row to inspect trace steps)</span>
          </div>
          <button onclick="loadRunsData()" class="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition" title="Refresh" aria-label="Refresh execution traces">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
          </button>
        </div>

        <div tabindex="0" role="region" aria-labelledby="traces-table-heading" class="table-wrapper">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-950/60 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800 font-semibold">
              <tr>
                <th scope="col" class="px-4 py-3">Run ID</th>
                <th scope="col" class="px-4 py-3">Status</th>
                <th scope="col" class="px-4 py-3">Steps</th>
                <th scope="col" class="px-4 py-3">Duration</th>
                <th scope="col" class="px-4 py-3">Tokens</th>
                <th scope="col" class="px-4 py-3">Est. Cost</th>
                <th scope="col" class="px-4 py-3">Started At</th>
              </tr>
            </thead>
            <tbody id="runs-table-body" class="divide-y divide-slate-800/60 text-slate-300">
              <tr>
                <td colspan="7" class="px-4 py-8 text-center text-slate-500">Loading traces...</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Run History & Events (persisted AgentEvent stream) -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
        <div class="p-4 border-b border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div class="flex items-center space-x-3">
            <h3 id="triage-runs-heading" class="font-semibold text-sm text-white">Run History &amp; Events</h3>
            <span class="text-xs text-slate-500 font-mono">tenant: <span id="runs-tenant-label" class="text-slate-400">personal</span></span>
            <span class="flex items-center space-x-1.5 text-xs">
              <span id="sse-dot" class="w-2 h-2 rounded-full bg-slate-600"></span>
              <span id="sse-status" class="text-slate-500">live feed idle</span>
            </span>
          </div>
          <button onclick="loadTriageRuns()" class="self-start p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition" title="Refresh" aria-label="Refresh run history">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
          </button>
        </div>

        <div tabindex="0" role="region" aria-labelledby="triage-runs-heading" class="table-wrapper">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-950/60 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800 font-semibold">
              <tr>
                <th scope="col" class="px-4 py-3">Run ID</th>
                <th scope="col" class="px-4 py-3">Status</th>
                <th scope="col" class="px-4 py-3">Scanned</th>
                <th scope="col" class="px-4 py-3">Processed</th>
                <th scope="col" class="px-4 py-3">Tokens</th>
                <th scope="col" class="px-4 py-3">Duration</th>
                <th scope="col" class="px-4 py-3">Started At</th>
                <th scope="col" class="px-4 py-3">Actions</th>
              </tr>
            </thead>
            <tbody id="triage-runs-table-body" class="divide-y divide-slate-800/60 text-slate-300">
              <tr>
                <td colspan="8" class="px-4 py-8 text-center text-slate-500">Loading run history...</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Event Viewer (per-run timeline, hidden until a run is selected) -->
      <div id="event-viewer" class="hidden bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
        <div class="p-4 border-b border-slate-800 flex items-center justify-between">
          <div class="min-w-0">
            <h3 class="font-semibold text-sm text-white">Event Timeline</h3>
            <div id="event-viewer-run" class="text-xs font-mono text-emerald-400 truncate mt-0.5"></div>
          </div>
          <button onclick="closeEventViewer()" class="text-xs text-slate-400 hover:text-white px-2.5 py-1 rounded-md hover:bg-slate-800 transition">Close</button>
        </div>
        <div id="event-timeline" class="max-h-96 overflow-y-auto divide-y divide-slate-800/60"></div>
      </div>

      <!-- Live Event Stream (SSE) -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
        <div class="p-4 border-b border-slate-800 flex items-center justify-between">
          <div class="flex items-center space-x-2">
            <h3 class="font-semibold text-sm text-white">Live Event Stream</h3>
            <span class="text-[11px] text-slate-500 font-mono">GET /api/events/stream</span>
          </div>
          <span class="text-[11px] text-slate-500">runs in flight, heartbeats &amp; lifecycle events — newest first</span>
        </div>
        <div id="live-event-feed" class="max-h-80 overflow-y-auto divide-y divide-slate-800/60">
          <div class="live-placeholder px-4 py-6 text-center text-slate-500 text-xs">Waiting for events...</div>
        </div>
      </div>

      <!-- Orphaned Runs (detection read-only; reaping explicit) -->
      <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
        <div class="p-4 border-b border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div class="flex items-center flex-wrap gap-3">
            <h3 class="font-semibold text-sm text-white">Orphaned Runs</h3>
            <span class="text-[11px] text-slate-500 font-mono">GET /api/triage/orphans</span>
            <span class="text-xs text-slate-500">stuck in <span class="font-mono">running</span> longer than</span>
            <select id="orphan-cutoff" onchange="loadOrphans()" class="bg-slate-950 border border-slate-700 text-xs rounded-md px-2 py-1 font-mono text-slate-300 focus:outline-none focus:border-emerald-500">
              <option value="6">6h</option>
              <option value="12">12h</option>
              <option value="24" selected>24h</option>
              <option value="72">72h</option>
            </select>
          </div>
          <div class="flex items-center gap-2 self-start">
            <button onclick="loadOrphans()" class="text-xs px-3 py-1.5 rounded-md bg-slate-800 text-slate-300 border border-slate-700 hover:bg-slate-700 transition">Detect</button>
            <button id="btn-reap-orphans" onclick="reapOrphans()" disabled class="text-xs px-3 py-1.5 rounded-md bg-rose-500/10 text-rose-400 border border-rose-500/20 hover:bg-rose-500/20 transition disabled:opacity-40 disabled:cursor-not-allowed">Reap Selected Cutoff</button>
          </div>
        </div>

        <div tabindex="0" role="region" aria-labelledby="orphans-table-heading" class="table-wrapper">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-950/60 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800 font-semibold">
              <tr>
                <th scope="col" class="px-4 py-3">Run ID</th>
                <th scope="col" class="px-4 py-3">Status</th>
                <th scope="col" class="px-4 py-3">Started At</th>
                <th scope="col" class="px-4 py-3">Error</th>
              </tr>
            </thead>
            <tbody id="orphans-table-body" class="divide-y divide-slate-800/60 text-slate-300">
              <tr>
                <td colspan="4" class="px-4 py-6 text-center text-slate-500 text-xs">Detection is read-only — press Detect to scan for orphaned runs.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

  </main>

  <!-- MODAL 1: Email Inspection Dialog (Native <dialog>) -->
  <dialog id="email-detail-dialog" aria-labelledby="email-dialog-title" class="bg-slate-900 border border-slate-700 rounded-2xl p-6 text-slate-100 max-w-2xl w-full shadow-2xl backdrop:bg-slate-950/75">
    <div class="flex items-center justify-between pb-3 border-b border-slate-800 mb-4">
      <h3 id="email-dialog-title" class="font-semibold text-base text-white">Email Triage Inspection</h3>
      <button onclick="closeEmailDetail()" class="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition" aria-label="Close dialog">
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
      </button>
    </div>
    <div id="email-dialog-content" class="space-y-4 text-xs">
      <!-- Injected dynamically -->
    </div>
    <div class="mt-6 pt-3 border-t border-slate-800 flex justify-end">
      <button onclick="closeEmailDetail()" autofocus class="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition">Close</button>
    </div>
  </dialog>

  <!-- MODAL 2: Run Trace Inspection Dialog (Native <dialog>) -->
  <dialog id="trace-detail-dialog" aria-labelledby="trace-dialog-title" class="bg-slate-900 border border-slate-700 rounded-2xl p-6 text-slate-100 max-w-3xl w-full shadow-2xl backdrop:bg-slate-950/75">
    <div class="flex items-center justify-between pb-3 border-b border-slate-800 mb-4">
      <div class="min-w-0">
        <h3 id="trace-dialog-title" class="font-semibold text-base text-white truncate">Agent Execution Trace</h3>
        <div id="trace-dialog-subtitle" class="text-xs font-mono text-emerald-400 truncate mt-0.5"></div>
      </div>
      <button onclick="closeTraceDetail()" class="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition" aria-label="Close dialog">
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
      </button>
    </div>
    <div id="trace-dialog-content" class="max-h-[70vh] overflow-y-auto space-y-4 text-xs pr-1">
      <!-- Injected dynamically -->
    </div>
    <div class="mt-6 pt-3 border-t border-slate-800 flex justify-end">
      <button onclick="closeTraceDetail()" autofocus class="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition">Close</button>
    </div>
  </dialog>

  <!-- MODAL 3: Confirmation Dialog (Accessible Native <dialog>) -->
  <dialog id="confirm-dialog" aria-labelledby="confirm-dialog-title" aria-describedby="confirm-dialog-msg" class="bg-slate-900 border border-slate-700 rounded-xl p-5 text-slate-100 max-w-md w-full shadow-2xl backdrop:bg-slate-950/75">
    <h3 id="confirm-dialog-title" class="font-semibold text-base text-white mb-2">Confirm Action</h3>
    <p id="confirm-dialog-msg" class="text-xs text-slate-300 mb-5 leading-relaxed"></p>
    <div class="flex items-center justify-end space-x-3">
      <button id="confirm-dialog-cancel" autofocus class="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition">Cancel</button>
      <button id="confirm-dialog-action" class="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-medium transition">Confirm</button>
    </div>
  </dialog>

  <!-- MODAL 4: Notification Dialog (Accessible Native <dialog>) -->
  <dialog id="alert-dialog" aria-labelledby="alert-dialog-title" aria-describedby="alert-dialog-msg" class="bg-slate-900 border border-slate-700 rounded-xl p-5 text-slate-100 max-w-md w-full shadow-2xl backdrop:bg-slate-950/75">
    <h3 id="alert-dialog-title" class="font-semibold text-base text-white mb-2">Notification</h3>
    <p id="alert-dialog-msg" class="text-xs text-slate-300 mb-5 leading-relaxed"></p>
    <div class="flex items-center justify-end">
      <button id="alert-dialog-ok" autofocus class="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition">OK</button>
    </div>
  </dialog>

  <!-- MODAL 5: Add Gmail Account Dialog (Accessible Native <dialog>) -->
  <dialog id="add-account-dialog" aria-labelledby="add-account-title" class="bg-slate-900 border border-slate-700 rounded-2xl p-6 text-slate-100 max-w-lg w-full shadow-2xl backdrop:bg-slate-950/75">
    <div class="flex items-center justify-between pb-3 border-b border-slate-800 mb-4">
      <h1 id="add-account-title" class="font-semibold text-base text-white">Connect Additional Gmail Account</h1>
      <button type="button" onclick="closeAddAccountDialog()" class="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition" aria-label="Close dialog">
        <svg aria-hidden="true" class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
      </button>
    </div>
    <p class="text-xs text-slate-300 mb-4 leading-relaxed">
      Authorize another one of your Gmail accounts using the same Google Cloud OAuth client (<code class="text-emerald-300 font-mono">GMAIL_CLIENT_ID</code>). Google will let you pick which mailbox to connect, and its tokens &amp; triage history will be stored separately.
    </p>
    <form id="add-account-form" onsubmit="submitAddAccount(event)" class="space-y-4 text-xs">
      <div>
        <label for="add-account-id" class="block font-medium text-slate-300 mb-1">Account ID / Folder Name (optional)</label>
        <p id="add-account-id-hint" class="text-[11px] text-slate-400 mb-1.5">Short slug such as <code class="font-mono text-slate-300">work</code> or <code class="font-mono text-slate-300">side-project</code>. Leave blank to auto-name from the email address.</p>
        <input type="text" id="add-account-id" aria-describedby="add-account-id-hint" placeholder="e.g. work" autofocus class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-emerald-500">
      </div>
      <div>
        <label for="add-account-label" class="block font-medium text-slate-300 mb-1">Display Label (optional)</label>
        <p id="add-account-label-hint" class="text-[11px] text-slate-400 mb-1.5">Friendly label shown in the Studio account switcher.</p>
        <input type="text" id="add-account-label" aria-describedby="add-account-label-hint" placeholder="e.g. Work Gmail" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500">
      </div>
      <div id="add-account-status" class="hidden p-3 rounded-lg border text-xs leading-relaxed"></div>
      <div class="pt-2 border-t border-slate-800 flex items-center justify-between gap-3">
        <span class="text-[11px] text-slate-500 font-mono">CLI: npm run auth:gmail -- --account=work</span>
        <div class="flex items-center space-x-2">
          <button type="button" onclick="closeAddAccountDialog()" class="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition">Cancel</button>
          <button type="submit" id="btn-authorize-google" class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition">Authorize with Google</button>
        </div>
      </div>
    </form>
  </dialog>

  <script>
    // --- Studio access token (enforced only when STUDIO_AUTH_TOKEN is set) ---
    // Open http://host:port/?token=<STUDIO_AUTH_TOKEN> once: the token moves
    // into a SameSite=Strict cookie and is stripped from the address bar so it
    // does not linger in history. EventSource cannot send an Authorization
    // header, so this cookie is the browser's credential for the SSE stream.
    const STUDIO_TOKEN_COOKIE = 'studio_token';

    (function bootstrapStudioToken() {
      const url = new URL(window.location.href);
      const token = url.searchParams.get('token');
      if (!token) return;
      document.cookie =
        STUDIO_TOKEN_COOKIE + '=' + encodeURIComponent(token) + '; Path=/; SameSite=Strict';
      try {
        localStorage.setItem(STUDIO_TOKEN_COOKIE, token);
      } catch (err) {
        // Private-mode storage failures are non-fatal; the cookie is enough.
      }
      url.searchParams.delete('token');
      window.history.replaceState({}, '', url.toString());
    })();

    (function installTokenPrompt() {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        return nativeFetch(input, init).then(function (res) {
          if (res.status === 401 && !window.__studioTokenPrompted) {
            window.__studioTokenPrompted = true;
            const token = window.prompt('Studio requires its access token (STUDIO_AUTH_TOKEN):');
            if (token) {
              document.cookie =
                STUDIO_TOKEN_COOKIE + '=' + encodeURIComponent(token) + '; Path=/; SameSite=Strict';
              window.location.reload();
            }
          }
          return res;
        });
      };
    })();

    // Universal HTML entity sanitizer to protect against stored XSS
    function esc(s) {
      return String(s === null || s === undefined ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    let activeCategory = '';
    let searchTimeout = null;
    let triagePage = 1;
    const triagePageSize = 25;
    let triageTotal = 0;
    let currentRecords = [];
    let currentRuns = [];
    let currentTraces = [];
    let currentAccounts = [];
    let oauthClientConfigured = false;
    let eventSource = null;
    let activeRunId = null;

    function currentTenant() {
      const select = document.getElementById('tenant-select');
      return (select && select.value) || 'personal';
    }

    function getAccountObj(id) {
      return currentAccounts.find(a => a.id === id) || null;
    }

    function formatAccountLabel(accOrId) {
      const acc = typeof accOrId === 'string' ? getAccountObj(accOrId) : accOrId;
      if (!acc) return String(accOrId || 'personal');
      return acc.emailAddress ? acc.emailAddress + ' (' + acc.id + ')' : acc.id;
    }

    function updateAccountDisplay() {
      const id = currentTenant();
      const acc = getAccountObj(id);
      const email = acc && acc.emailAddress ? acc.emailAddress : '';
      const configured = acc ? Boolean(acc.configured) : false;

      const emailEl = document.getElementById('active-account-email');
      const idBadge = document.getElementById('active-account-id-badge');
      const authBadge = document.getElementById('active-account-auth-badge');
      const targetEl = document.getElementById('triage-target-account');
      const tableBadge = document.getElementById('triage-account-badge');
      const runsLabel = document.getElementById('runs-tenant-label');
      const schedLabel = document.getElementById('scheduler-account-label');
      const gmailDot = document.getElementById('gmail-dot');
      const gmailStatus = document.getElementById('gmail-status');
      const gmailNotice = document.getElementById('gmail-notice');
      const removeBtn = document.getElementById('btn-remove-account');

      const displayText = email ? email : (id + ' (email not resolved yet)');
      if (emailEl) {
        emailEl.textContent = email ? email : (configured ? id + ' (connected)' : id + ' (not authorized)');
      }
      if (idBadge) idBadge.textContent = id;
      if (authBadge) {
        if (configured) {
          authBadge.className = 'px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-mono text-[10px]';
          authBadge.textContent = 'Connected';
        } else {
          authBadge.className = 'px-1.5 py-0.5 rounded bg-rose-500/10 text-rose-400 border border-rose-500/20 font-mono text-[10px]';
          authBadge.textContent = 'Needs OAuth';
        }
      }
      if (targetEl) targetEl.textContent = email ? email + ' (' + id + ')' : id;
      if (tableBadge) tableBadge.textContent = email ? email + ' (' + id + ')' : id;
      if (runsLabel) runsLabel.textContent = email ? email + ' (' + id + ')' : id;
      if (schedLabel) schedLabel.textContent = email ? email + ' (' + id + ')' : id;

      if (gmailDot && gmailStatus) {
        if (configured) {
          gmailDot.className = 'w-2 h-2 rounded-full bg-emerald-400';
          gmailStatus.textContent = email || id;
          if (gmailNotice) gmailNotice.classList.add('hidden');
        } else {
          gmailDot.className = 'w-2 h-2 rounded-full bg-rose-400';
          gmailStatus.textContent = id + ' (not configured)';
          if (gmailNotice) gmailNotice.classList.remove('hidden');
        }
      }

      if (removeBtn) {
        if (acc && acc.source === 'store') {
          removeBtn.classList.remove('hidden');
        } else {
          removeBtn.classList.add('hidden');
        }
      }
    }

    // Modal helpers replacing window.confirm and window.alert
    function showConfirm(title, message, isDanger = true) {
      return new Promise((resolve) => {
        const dialog = document.getElementById('confirm-dialog');
        const titleEl = document.getElementById('confirm-dialog-title');
        const msgEl = document.getElementById('confirm-dialog-msg');
        const cancelBtn = document.getElementById('confirm-dialog-cancel');
        const actionBtn = document.getElementById('confirm-dialog-action');

        titleEl.textContent = title;
        msgEl.textContent = message;
        actionBtn.className = isDanger 
          ? 'px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-medium transition'
          : 'px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition';
        actionBtn.textContent = isDanger ? 'Confirm' : 'Proceed';

        let settled = false;
        const cleanup = () => {
          cancelBtn.removeEventListener('click', onCancel);
          actionBtn.removeEventListener('click', onAction);
          dialog.removeEventListener('close', onClose);
        };

        const onCancel = () => {
          settled = true;
          cleanup();
          dialog.close();
          resolve(false);
        };
        const onAction = () => {
          settled = true;
          cleanup();
          dialog.close();
          resolve(true);
        };
        const onClose = () => {
          if (!settled) {
            settled = true;
            cleanup();
            resolve(false);
          }
        };

        cancelBtn.addEventListener('click', onCancel);
        actionBtn.addEventListener('click', onAction);
        dialog.addEventListener('close', onClose);
        dialog.showModal();
      });
    }

    function showAlert(title, message) {
      return new Promise((resolve) => {
        const dialog = document.getElementById('alert-dialog');
        const titleEl = document.getElementById('alert-dialog-title');
        const msgEl = document.getElementById('alert-dialog-msg');
        const okBtn = document.getElementById('alert-dialog-ok');

        titleEl.textContent = title;
        msgEl.textContent = message;

        const onClose = () => {
          okBtn.removeEventListener('click', onOk);
          dialog.removeEventListener('close', onClose);
          resolve();
        };
        const onOk = () => {
          dialog.close();
        };

        okBtn.addEventListener('click', onOk);
        dialog.addEventListener('close', onClose);
        dialog.showModal();
      });
    }

    function switchTab(tab) {
      const triageTab = document.getElementById('tab-triage');
      const obsTab = document.getElementById('tab-observability');
      const triageBtn = document.getElementById('tab-triage-btn');
      const obsBtn = document.getElementById('tab-observability-btn');

      if (tab === 'triage') {
        triageTab.classList.remove('hidden');
        obsTab.classList.add('hidden');
        triageBtn.className = 'px-3.5 py-1.5 text-sm font-medium rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 transition';
        obsBtn.className = 'px-3.5 py-1.5 text-sm font-medium rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 transition';
        loadTriageData();
        closeEventViewer();
      } else {
        triageTab.classList.add('hidden');
        obsTab.classList.remove('hidden');
        obsBtn.className = 'px-3.5 py-1.5 text-sm font-medium rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 transition';
        triageBtn.className = 'px-3.5 py-1.5 text-sm font-medium rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 transition';
        loadRunsData();
        loadTriageRuns();
        loadOrphans();
      }
    }

    async function loadTenants() {
      try {
        const res = await fetch('/api/accounts');
        const data = await res.json();
        const select = document.getElementById('tenant-select');
        const prev = select.dataset.userSelected ? select.value : '';
        oauthClientConfigured = Boolean(data.oauthClientConfigured);
        currentAccounts = data.accounts || [{ id: 'personal', label: 'Personal', configured: false, isActive: true, recordCount: 0 }];
        const activeId = prev || data.activeAccountId || (currentAccounts[0] && currentAccounts[0].id) || 'personal';

        select.innerHTML = '';
        for (const acc of currentAccounts) {
          const opt = document.createElement('option');
          opt.value = acc.id;
          const namePart = acc.emailAddress ? acc.emailAddress + ' (' + acc.id + ')' : acc.id;
          const countPart = acc.recordCount ? ' — ' + acc.recordCount + ' triaged' : '';
          const statusPart = acc.configured ? '' : ' [not linked]';
          opt.textContent = namePart + countPart + statusPart;
          if (acc.id === activeId) opt.selected = true;
          select.appendChild(opt);
        }
        updateAccountDisplay();
      } catch (err) {
        console.error('Failed to load accounts:', err);
      }
    }

    async function loadStatus() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();
        document.getElementById('model-name').textContent = data.model + ' (' + data.provider + ')';
        const providerBadge = document.getElementById('provider-badge');
        if (providerBadge && data.provider) {
          providerBadge.textContent = data.provider + ' · ' + data.model;
        }
        oauthClientConfigured = Boolean(data.oauthClientConfigured);

        if (currentAccounts.length === 0) {
          const gmailDot = document.getElementById('gmail-dot');
          const gmailStatus = document.getElementById('gmail-status');
          const gmailNotice = document.getElementById('gmail-notice');
          if (data.gmailConfigured) {
            gmailDot.className = 'w-2 h-2 rounded-full bg-emerald-400';
            gmailStatus.textContent = data.activeEmailAddress || data.activeAccountId || 'Connected';
            if (gmailNotice) gmailNotice.classList.add('hidden');
          } else {
            gmailDot.className = 'w-2 h-2 rounded-full bg-rose-400';
            gmailStatus.textContent = 'Not configured';
            if (gmailNotice) gmailNotice.classList.remove('hidden');
          }
        } else {
          updateAccountDisplay();
        }

        const gwDot = document.getElementById('gateway-dot');
        const gwStatus = document.getElementById('gateway-status');
        if (data.gatewayHealthy) {
          gwDot.className = 'w-2 h-2 rounded-full bg-emerald-400';
          gwStatus.textContent = 'Healthy';
        } else {
          gwDot.className = 'w-2 h-2 rounded-full bg-amber-400';
          gwStatus.textContent = 'Offline / Direct';
        }
      } catch (err) {
        console.error('Failed to load status:', err);
      }
    }

    async function loadSchedulerStatus() {
      try {
        const res = await fetch('/api/scheduler');
        const data = await res.json();
        const s = data.status || {};

        const badge = document.getElementById('scheduler-badge');
        const toggleBtn = document.getElementById('btn-scheduler-toggle');
        const nextRunEl = document.getElementById('scheduler-next-run');
        const schedLabel = document.getElementById('scheduler-account-label');

        if (schedLabel) {
          const targetId = s.running ? (s.accountId || s.tenantId || currentTenant()) : currentTenant();
          schedLabel.textContent = s.running && s.emailAddress ? s.emailAddress + ' (' + targetId + ')' : formatAccountLabel(targetId);
        }

        if (s.running) {
          badge.className = 'px-2 py-0.5 rounded text-[11px] font-mono border bg-emerald-500/10 text-emerald-400 border-emerald-500/20 animate-pulse';
          badge.textContent = s.schedule ? 'ACTIVE (cron ' + s.schedule + ')' : 'ACTIVE (every ' + s.intervalMinutes + 'm)';
          toggleBtn.textContent = 'Stop Scheduler';
          toggleBtn.className = 'w-full bg-rose-600 hover:bg-rose-500 text-white font-medium px-4 py-2 rounded-lg text-xs transition';
          nextRunEl.textContent = 'Next run: ' + (s.nextRunAt ? s.nextRunAt.slice(11, 19) : '—');
        } else {
          badge.className = 'px-2 py-0.5 rounded text-[11px] font-mono border bg-slate-800 text-slate-400 border-slate-700';
          badge.textContent = 'INACTIVE';
          toggleBtn.textContent = 'Start Scheduler';
          toggleBtn.className = 'w-full bg-emerald-600 hover:bg-emerald-500 text-white font-medium px-4 py-2 rounded-lg text-xs transition';
          nextRunEl.textContent = 'Next run: —';
        }
      } catch (err) {
        console.error('Failed to load scheduler status:', err);
      }
    }

    async function previewCron() {
      const el = document.getElementById('cron-preview');
      if (!el) return;
      const schedule = (document.getElementById('sched-cron')?.value || '').trim();
      el.classList.remove('hidden');
      if (!schedule) {
        el.className = 'mt-2 text-[11px] font-mono text-rose-400';
        el.textContent = 'Enter a cron expression to preview.';
        return;
      }
      try {
        const res = await fetch('/api/scheduler/preview?schedule=' + encodeURIComponent(schedule) + '&count=5');
        const data = await res.json();
        if (!res.ok) {
          el.className = 'mt-2 text-[11px] font-mono text-rose-400';
          el.textContent = data.error || 'Invalid cron expression.';
          return;
        }
        const next = (data.occurrences || []).map(function (iso) { return new Date(iso).toLocaleString(); }).join('  ·  ');
        el.className = 'mt-2 text-[11px] font-mono text-slate-400';
        el.textContent = 'Next ' + data.count + ' (local time): ' + next;
      } catch (err) {
        el.className = 'mt-2 text-[11px] font-mono text-rose-400';
        el.textContent = 'Preview failed: ' + err.message;
      }
    }

    async function toggleScheduler() {
      try {
        const statusRes = await fetch('/api/scheduler');
        const statusData = await statusRes.json();
        const isRunning = Boolean(statusData.status?.running);

        if (isRunning) {
          const res = await fetch('/api/scheduler/stop', { method: 'POST' });
          await res.json();
          await showAlert('Scheduler Stopped', 'Autonomous background triage scheduler was stopped.');
        } else {
          const intervalMinutes = parseInt(document.getElementById('sched-interval').value, 10) || 15;
          const schedule = (document.getElementById('sched-cron')?.value || '').trim();
          const dryRun = document.getElementById('sched-mode').value === 'dry-run';
          const maxTotalMessages = parseInt(document.getElementById('sched-batch').value, 10) || 20;
          const allowArchiving = Boolean(document.getElementById('sched-archive')?.checked);
          const tenantId = currentTenant();

          const res = await fetch('/api/scheduler/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              intervalMinutes,
              schedule: schedule || undefined,
              dryRun,
              maxTotalMessages,
              allowArchiving,
              tenantId,
              accountId: tenantId
            })
          });
          const started = await res.json();
          if (!res.ok) {
            await showAlert('Scheduler Error', started.error || 'Could not start the scheduler.');
            return;
          }
          await showAlert('Scheduler Started', 'Background triage for ' + formatAccountLabel(tenantId) + ' will execute ' + (schedule ? 'on cron ' + schedule + ' (local time).' : 'automatically every ' + intervalMinutes + ' minutes.'));
        }
        loadSchedulerStatus();
      } catch (err) {
        showAlert('Scheduler Error', err.message);
      }
    }

    async function loadTriageData() {
      await loadTriageStats();
      await loadTriageRecords();
    }

    async function loadTriageStats() {
      const tenant = currentTenant();
      try {
        const statsRes = await fetch('/api/triage/stats?tenant=' + encodeURIComponent(tenant));
        const statsData = await statsRes.json();
        const s = statsData.stats || {};

        document.getElementById('stat-total').textContent = (s.totalRecorded || 0).toLocaleString();
        document.getElementById('stat-action').textContent = (s.actionRequiredCount || 0).toLocaleString();
        
        // Accurate database-wide retained / archived counts
        if (s.retainedCount !== undefined) {
          document.getElementById('stat-inbox').textContent = s.retainedCount.toLocaleString();
        }
        if (s.archivedCount !== undefined) {
          document.getElementById('stat-archive').textContent = s.archivedCount.toLocaleString();
        }
        
        // Render category pills
        const chipsContainer = document.getElementById('category-chips');
        chipsContainer.innerHTML = '<span class="text-xs text-slate-400 mr-1">Categories:</span>';
        
        const allBtn = document.createElement('button');
        allBtn.textContent = 'All (' + (s.totalRecorded || 0) + ')';
        allBtn.className = 'text-xs px-2.5 py-1 rounded-full ' + (!activeCategory ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' : 'bg-slate-800 text-slate-400 border border-slate-700 hover:bg-slate-700 transition');
        allBtn.onclick = () => filterCategory('');
        chipsContainer.appendChild(allBtn);

        for (const [cat, count] of Object.entries(s.byCategory || {})) {
          const btn = document.createElement('button');
          btn.textContent = cat + ' (' + count + ')';
          btn.className = 'text-xs px-2.5 py-1 rounded-full ' + (activeCategory === cat ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' : 'bg-slate-800 text-slate-400 border border-slate-700 hover:bg-slate-700 transition');
          btn.onclick = () => filterCategory(cat);
          chipsContainer.appendChild(btn);
        }
      } catch (err) {
        console.error('Failed to load triage stats:', err);
      }
    }

    async function loadTriageRecords() {
      const tenant = currentTenant();
      const search = document.getElementById('search-input').value.trim();
      const offset = (triagePage - 1) * triagePageSize;
      
      try {
        let url = '/api/triage/records?tenant=' + encodeURIComponent(tenant) + 
                  '&limit=' + triagePageSize + 
                  '&offset=' + offset;
        if (activeCategory) url += '&category=' + encodeURIComponent(activeCategory);
        if (search) url += '&search=' + encodeURIComponent(search);

        const recRes = await fetch(url);
        const recData = await recRes.json();
        currentRecords = recData.records || [];
        triageTotal = recData.total !== undefined ? recData.total : currentRecords.length;

        document.getElementById('record-count-badge').textContent = triageTotal + ' records';

        // Update pagination controls
        const start = triageTotal > 0 ? offset + 1 : 0;
        const end = Math.min(offset + currentRecords.length, triageTotal);
        document.getElementById('triage-page-info').textContent = 'Showing ' + start + ' to ' + end + ' of ' + triageTotal + ' records';
        document.getElementById('triage-page-current').textContent = 'Page ' + triagePage;
        document.getElementById('btn-triage-prev').disabled = triagePage <= 1;
        document.getElementById('btn-triage-next').disabled = end >= triageTotal;

        const tbody = document.getElementById('triage-table-body');
        if (currentRecords.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-slate-500">No email records found. Run a triage batch above!</td></tr>';
          return;
        }

        tbody.innerHTML = currentRecords.map((r, idx) => {
          const catColors = {
            finance: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30',
            notifications: 'bg-blue-500/10 text-blue-400 border-blue-500/30',
            work: 'bg-purple-500/10 text-purple-400 border-purple-500/30',
            receipts: 'bg-teal-500/10 text-teal-400 border-teal-500/30',
            social: 'bg-pink-500/10 text-pink-400 border-pink-500/30',
            newsletters: 'bg-amber-500/10 text-amber-400 border-amber-500/30',
          };
          const badgeClass = catColors[r.category] || 'bg-slate-800 text-slate-300 border-slate-700';
          const labels = Array.isArray(r.labelsApplied) ? r.labelsApplied : [];
          const labelsHtml = labels.length > 0 
            ? labels.map(l => '<span class="inline-block px-2 py-0.5 rounded text-[11px] font-mono bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 mr-1 mb-1">' + esc(l) + '</span>').join('')
            : '<span class="text-slate-500">(none)</span>';

          const inboxDecisionHtml = r.retainedInInbox
            ? '<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">KEEP IN INBOX</span>'
            : (r.status === 'applied'
                ? '<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">ARCHIVED</span>'
                : '<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20">ARCHIVE CANDIDATE</span>');

          // Human-in-the-Loop Actions (Approve / Undo)
          const statusBadge = r.status === 'dry_run'
            ? '<span class="text-slate-500 font-mono">[dry-run]</span> <button onclick="event.stopPropagation(); approveMessageAt(' + idx + ')" class="ml-1.5 text-emerald-400 hover:text-emerald-300 font-mono text-[10px] underline cursor-pointer">Approve</button>'
            : (r.status === 'applied'
                ? '<span class="text-emerald-400 font-mono">[applied]</span> <button onclick="event.stopPropagation(); rollbackMessageAt(' + idx + ')" class="ml-1.5 text-rose-400 hover:text-rose-300 font-mono text-[10px] underline cursor-pointer">Undo</button>'
                : (r.status === 'rolled_back'
                    ? '<span class="text-purple-400 font-mono">[rolled_back]</span>'
                    : '<span class="text-slate-400 font-mono">[' + esc(r.status) + ']</span>'));

          return '<tr onclick="openEmailDetail(' + idx + ')" class="hover:bg-slate-800/40 transition cursor-pointer">' +
            '<td class="px-4 py-3">' +
              '<div class="font-medium text-slate-200 truncate max-w-[180px]">' + esc(r.sender || '(unknown)') + '</div>' +
              '<div class="text-[10px] text-slate-500 font-mono mt-0.5">' + esc(r.receivedAt ? r.receivedAt.slice(0, 22) : '') + '</div>' +
            '</td>' +
            '<td class="px-4 py-3 max-w-sm">' +
              '<div class="font-medium text-slate-200 truncate">' + esc(r.subject || '(no subject)') + '</div>' +
              '<div class="text-[11px] text-slate-400 truncate mt-0.5">' + (r.suggestedAction ? 'Action: ' + esc(r.suggestedAction) + ' — ' : '') + esc(r.error || '') + '</div>' +
            '</td>' +
            '<td class="px-4 py-3 whitespace-nowrap">' +
              '<span class="inline-block px-2 py-0.5 rounded text-[11px] font-medium border ' + badgeClass + '">' + esc(r.category) + '</span>' +
              '<span class="text-[10px] text-slate-500 ml-1">' + Math.round((r.confidence || 0) * 100) + '%</span>' +
            '</td>' +
            '<td class="px-4 py-3 max-w-xs">' + labelsHtml + '</td>' +
            '<td class="px-4 py-3 whitespace-nowrap">' + inboxDecisionHtml + '</td>' +
            '<td class="px-4 py-3 max-w-xs text-slate-400 text-[11px]">' +
              (r.importance === 'high' ? '⚡ High importance; ' : '') +
              (r.actionRequired ? '⚠️ Action expected; ' : '') +
              statusBadge +
            '</td>' +
          '</tr>';
        }).join('');

      } catch (err) {
        console.error('Failed to load triage records:', err);
      }
    }

    function filterCategory(cat) {
      activeCategory = cat;
      triagePage = 1;
      loadTriageStats();
      loadTriageRecords();
    }

    function debounceSearch() {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => {
        triagePage = 1;
        loadTriageRecords();
      }, 250);
    }

    function prevTriagePage() {
      if (triagePage > 1) {
        triagePage--;
        loadTriageRecords();
      }
    }

    function nextTriagePage() {
      triagePage++;
      loadTriageRecords();
    }

    function openEmailDetail(idx) {
      const r = currentRecords[idx];
      if (!r) return;

      const content = document.getElementById('email-dialog-content');
      const labels = Array.isArray(r.labelsApplied) ? r.labelsApplied : [];
      const labelsRemoved = Array.isArray(r.labelsRemoved) ? r.labelsRemoved : [];

      content.innerHTML = 
        '<div class="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-2">' +
          '<div class="flex items-start justify-between">' +
            '<div class="text-sm font-semibold text-white">' + esc(r.subject || '(no subject)') + '</div>' +
            '<span class="text-xs px-2 py-0.5 rounded font-mono border ' + (r.retainedInInbox ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30' : 'bg-amber-500/10 text-amber-400 border-amber-500/30') + '">' +
              (r.retainedInInbox ? 'RETAINED IN INBOX' : 'ARCHIVED') +
            '</span>' +
          '</div>' +
          '<div class="text-slate-400 flex flex-wrap gap-x-4 gap-y-1">' +
            '<div><span class="text-slate-500">From:</span> ' + esc(r.sender || '(unknown)') + '</div>' +
            '<div><span class="text-slate-500">Date:</span> ' + esc(r.receivedAt || '—') + '</div>' +
            '<div><span class="text-slate-500">Status:</span> ' + esc(r.status) + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="grid grid-cols-2 gap-3">' +
          '<div class="bg-slate-950 p-3 rounded-lg border border-slate-800">' +
            '<div class="text-[11px] text-slate-500 uppercase font-medium">Classification</div>' +
            '<div class="text-sm font-bold text-emerald-400 mt-1 capitalize">' + esc(r.category) + ' (' + Math.round((r.confidence || 0) * 100) + '%)</div>' +
            '<div class="text-[11px] text-slate-400 mt-1">Importance: <span class="font-medium text-slate-200">' + esc(r.importance) + '</span> | Urgency: <span class="font-medium text-slate-200">' + esc(r.urgency) + '</span></div>' +
          '</div>' +
          '<div class="bg-slate-950 p-3 rounded-lg border border-slate-800">' +
            '<div class="text-[11px] text-slate-500 uppercase font-medium">Action &amp; Policy</div>' +
            '<div class="text-sm font-bold text-white mt-1">' + (r.actionRequired ? '⚠️ Action Required' : '✓ No Action') + '</div>' +
            '<div class="text-[11px] text-slate-400 mt-1">Suggested: <span class="font-medium text-slate-200">' + esc(r.suggestedAction || 'none') + '</span></div>' +
          '</div>' +
        '</div>' +
        '<div class="bg-slate-950 p-3 rounded-lg border border-slate-800">' +
          '<div class="text-[11px] text-slate-500 uppercase font-medium mb-1.5">Taxonomy Labels</div>' +
          '<div class="flex flex-wrap gap-1">' +
            (labels.length > 0 
              ? labels.map(l => '<span class="px-2 py-0.5 rounded text-xs font-mono bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">+ ' + esc(l) + '</span>').join('')
              : '<span class="text-slate-500 text-xs">No labels added</span>') +
            (labelsRemoved.length > 0 
              ? labelsRemoved.map(l => '<span class="px-2 py-0.5 rounded text-xs font-mono bg-rose-500/10 text-rose-300 border border-rose-500/20">- ' + esc(l) + '</span>').join('')
              : '') +
          '</div>' +
        '</div>' +
        '<details class="bg-slate-950 rounded-lg border border-slate-800">' +
          '<summary class="px-3 py-2 cursor-pointer text-slate-400 hover:text-white select-none text-[11px] font-medium">Raw Payload (Message &amp; Thread IDs)</summary>' +
          '<pre class="p-3 text-[10px] text-slate-300 overflow-x-auto whitespace-pre-wrap font-mono">' + esc(JSON.stringify(r, null, 2)) + '</pre>' +
        '</details>';

      document.getElementById('email-detail-dialog').showModal();
    }

    function closeEmailDetail() {
      document.getElementById('email-detail-dialog').close();
    }

    function approveMessageAt(idx) {
      const r = currentRecords[idx];
      if (r && r.messageId) approveMessage(r.messageId);
    }

    function rollbackMessageAt(idx) {
      const r = currentRecords[idx];
      if (r && r.messageId) rollbackMessage(r.messageId);
    }

    async function approveMessage(messageId) {
      const confirmed = await showConfirm(
        'Approve & Apply Action',
        'Apply the proposed label and archiving decision for email ' + messageId + ' to Gmail?',
        false
      );
      if (!confirmed) return;

      const tenant = currentTenant();
      try {
        const res = await fetch('/api/triage/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenantId: tenant, messageId })
        });
        const data = await res.json();
        if (data.ok) {
          await showAlert('Action Applied', 'Email ' + messageId + ' labels were successfully applied to Gmail!');
          loadTriageData();
        } else {
          await showAlert('Approval Failed', data.error || 'Failed to approve message action.');
        }
      } catch (err) {
        await showAlert('Error', 'Network error during approval: ' + err.message);
      }
    }

    async function triggerCleanup(e) {
      e.preventDefault();
      const btn = document.getElementById('btn-run');
      const btnText = document.getElementById('btn-run-text');
      const spinner = document.getElementById('btn-spinner');
      const progressContainer = document.getElementById('progress-container');
      const progressBar = document.getElementById('progress-bar');
      const progressStatus = document.getElementById('progress-status');
      const progressCounts = document.getElementById('progress-counts');

      const tenantId = currentTenant();
      const batchSize = parseInt(document.getElementById('form-batch-size').value, 10) || 10;
      const maxTotalMessages = parseInt(document.getElementById('form-limit').value, 10) || 10;
      const query = document.getElementById('form-query').value || 'label:INBOX';
      const isDryRun = document.getElementById('form-mode').value === 'dry-run';
      const allowArchiving = Boolean(document.getElementById('form-archive')?.checked);

      btn.disabled = true;
      btnText.textContent = 'Processing...';
      spinner.classList.remove('hidden');
      progressContainer.classList.remove('hidden');
      progressBar.className = 'bg-emerald-500 h-1.5 rounded-full transition-all duration-300 w-[5%]';
      progressStatus.className = 'font-medium text-emerald-400';
      progressStatus.textContent = 'Starting classification batch for ' + formatAccountLabel(tenantId) + '...';
      progressCounts.textContent = 'Scanning emails...';

      activeRunId = 'studio-run-' + Date.now();

      try {
        const res = await fetch('/api/cleanup/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountId: tenantId,
            tenantId,
            batchSize,
            maxTotalMessages,
            query,
            dryRun: isDryRun,
            allowArchiving,
            resume: true
          })
        });

        const data = await res.json();

        if (!data.ok) {
          progressBar.className = 'bg-rose-500 h-1.5 rounded-full transition-all duration-300 w-full';
          progressStatus.textContent = 'Error: ' + (data.error || 'Run failed');
          progressStatus.className = 'font-medium text-rose-400';
        } else {
          progressBar.className = 'bg-emerald-500 h-1.5 rounded-full transition-all duration-300 w-full';
          progressStatus.textContent = 'Triage completed successfully for ' + formatAccountLabel(tenantId) + '!';
          progressStatus.className = 'font-medium text-emerald-400';
          progressCounts.textContent = 'Scanned: ' + data.report.totalScanned + ' | Skipped: ' + data.report.totalSkipped + ' | Processed: ' + data.report.totalProcessed;
          loadTenants();
          loadTriageData();
          loadTriageRuns();
        }
      } catch (err) {
        progressBar.className = 'bg-rose-500 h-1.5 rounded-full transition-all duration-300 w-full';
        progressStatus.textContent = 'Network error: ' + err.message;
        progressStatus.className = 'font-medium text-rose-400';
      } finally {
        activeRunId = null;
        btn.disabled = false;
        btnText.textContent = 'Start Triage Run';
        spinner.classList.add('hidden');
      }
    }

    async function rollbackMessage(messageId) {
      const confirmed = await showConfirm(
        'Rollback Email Decision',
        'Are you sure you want to rollback actions for email ' + messageId + '? This will restore the INBOX label and remove applied AI labels.'
      );
      if (!confirmed) return;

      const tenant = currentTenant();
      try {
        const res = await fetch('/api/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenantId: tenant, messageId })
        });
        const data = await res.json();
        if (data.ok) {
          await showAlert('Rollback Complete', 'Email ' + messageId + ' successfully rolled back!');
          loadTriageData();
        } else {
          await showAlert('Rollback Failed', data.error || (data.result && data.result.error) || 'Unknown error');
        }
      } catch (err) {
        await showAlert('Error', 'Network error during rollback: ' + err.message);
      }
    }

    function rollbackRunAt(idx) {
      const r = currentRuns[idx];
      if (r && r.runId) rollbackRun(r.runId);
    }

    async function rollbackRun(runId) {
      const confirmed = await showConfirm(
        'Rollback Entire Triage Run',
        'Are you sure you want to undo ALL label applications and archiving performed in run ' + runId + '? This will restore the INBOX label for all affected messages.'
      );
      if (!confirmed) return;

      const tenant = currentTenant();
      try {
        const res = await fetch('/api/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenantId: tenant, runId })
        });
        const data = await res.json();
        if (data.ok) {
          const resObj = data.result || {};
          await showAlert(
            'Run Rollback Completed',
            'Successfully rolled back ' + (resObj.totalRolledBack || 0) + ' messages (' + (resObj.totalFailed || 0) + ' failed).'
          );
          loadTriageData();
          loadTriageRuns();
        } else {
          await showAlert('Run Rollback Failed', data.error || 'Unknown error during run rollback.');
        }
      } catch (err) {
        await showAlert('Error', 'Network error during run rollback: ' + err.message);
      }
    }

    async function loadRunsData() {
      try {
        const res = await fetch('/api/runs');
        const data = await res.json();
        const runs = data.runs || [];

        // Stats
        document.getElementById('stat-runs-total').textContent = runs.length;
        let successful = 0;
        let totalLatency = 0;
        let totalTokens = 0;
        let totalCost = 0;

        for (const r of runs) {
          if (r.ok) successful++;
          totalLatency += r.durationMs || 0;
          totalTokens += r.usage?.total_tokens || 0;
          totalCost += r.estimatedCostUsd || 0;
        }

        const rate = runs.length > 0 ? Math.round((successful / runs.length) * 100) : 100;
        document.getElementById('stat-runs-rate').textContent = rate + '%';
        const avgLat = runs.length > 0 ? (totalLatency / runs.length / 1000).toFixed(1) : 0;
        document.getElementById('stat-runs-latency').textContent = avgLat + 's';
        document.getElementById('stat-runs-tokens').textContent = totalTokens.toLocaleString() + ' ($' + totalCost.toFixed(4) + ')';

        const tbody = document.getElementById('runs-table-body');
        if (runs.length === 0) {
          tbody.innerHTML = '<tr><td colspan="7" class="px-4 py-8 text-center text-slate-500">No agent run traces recorded yet.</td></tr>';
          return;
        }

        currentTraces = runs;
        tbody.innerHTML = runs.map((r, idx) => {
          const statusHtml = r.ok 
            ? '<span class="px-2 py-0.5 rounded text-[11px] font-mono bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">OK</span>'
            : '<span class="px-2 py-0.5 rounded text-[11px] font-mono bg-rose-500/10 text-rose-400 border border-rose-500/20">FAILED</span>';

          const durationSec = ((r.durationMs || 0) / 1000).toFixed(2) + 's';
          return '<tr onclick="openRunTraceAt(' + idx + ')" class="hover:bg-slate-800/40 transition cursor-pointer">' +
            '<td class="px-4 py-3 font-mono text-emerald-400 font-medium">' + esc(r.runId) + '</td>' +
            '<td class="px-4 py-3">' + statusHtml + '</td>' +
            '<td class="px-4 py-3 font-mono text-slate-300">' + esc(r.steps) + '</td>' +
            '<td class="px-4 py-3 font-mono text-slate-300">' + esc(durationSec) + '</td>' +
            '<td class="px-4 py-3 font-mono text-slate-300">' + (r.usage?.total_tokens || 0).toLocaleString() + '</td>' +
            '<td class="px-4 py-3 font-mono text-slate-400">$' + (r.estimatedCostUsd || 0).toFixed(4) + '</td>' +
            '<td class="px-4 py-3 text-slate-500 font-mono text-[11px]">' + esc(r.startedAt ? r.startedAt.slice(0, 19).replace('T', ' ') : '') + '</td>' +
          '</tr>';
        }).join('');

      } catch (err) {
        console.error('Failed to load runs:', err);
      }
    }

    function openRunTraceAt(idx) {
      const r = currentTraces[idx];
      if (r && r.runId) openRunTrace(r.runId);
    }

    async function openRunTrace(runId) {
      try {
        const res = await fetch('/api/runs/' + encodeURIComponent(runId));
        if (!res.ok) {
          showAlert('Run Not Found', 'Trace with ID ' + runId + ' was not found.');
          return;
        }
        const data = await res.json();
        const r = data.run;

        document.getElementById('trace-dialog-subtitle').textContent = runId;
        const container = document.getElementById('trace-dialog-content');

        const durationSec = ((r.durationMs || 0) / 1000).toFixed(2) + 's';
        const llmCalls = Array.isArray(r.llmCalls) ? r.llmCalls : [];
        const toolCalls = Array.isArray(r.toolCalls) ? r.toolCalls : [];
        const events = Array.isArray(r.events) ? r.events : [];

        container.innerHTML = 
          '<div class="grid grid-cols-2 md:grid-cols-4 gap-3 bg-slate-950 p-3.5 rounded-xl border border-slate-800">' +
            '<div><div class="text-[10px] text-slate-500 uppercase">Agent</div><div class="font-semibold text-white mt-0.5">' + esc(r.agent || 'echo-ops') + '</div></div>' +
            '<div><div class="text-[10px] text-slate-500 uppercase">Status</div><div class="font-semibold mt-0.5 ' + (r.ok ? 'text-emerald-400' : 'text-rose-400') + '">' + (r.ok ? 'SUCCESS' : 'FAILED') + '</div></div>' +
            '<div><div class="text-[10px] text-slate-500 uppercase">Duration</div><div class="font-mono text-white mt-0.5">' + esc(durationSec) + '</div></div>' +
            '<div><div class="text-[10px] text-slate-500 uppercase">Total Tokens</div><div class="font-mono text-emerald-400 mt-0.5">' + (r.usage?.total_tokens || 0).toLocaleString() + '</div></div>' +
          '</div>' +
          '<div>' +
            '<h4 class="font-semibold text-xs text-slate-200 mb-2">LLM Invocations &amp; Gateway Cache (' + llmCalls.length + ')</h4>' +
            '<div class="space-y-2">' +
              (llmCalls.length > 0 
                ? llmCalls.map((llm, idx) => 
                    '<div class="bg-slate-950 p-3 rounded-lg border border-slate-800 text-xs">' +
                      '<div class="flex items-center justify-between font-mono">' +
                        '<span class="text-emerald-400 font-bold">Call #' + (idx + 1) + ' (Step ' + llm.step + ')</span>' +
                        '<span class="text-slate-400">' + esc(llm.model) + ' — ' + (llm.latencyMs || 0) + 'ms</span>' +
                      '</div>' +
                      '<div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400 font-mono">' +
                        '<div>Tokens: <span class="text-slate-200">' + (llm.usage?.total_tokens || 0) + '</span> (p:' + (llm.usage?.prompt_tokens || 0) + ' c:' + (llm.usage?.completion_tokens || 0) + ')</div>' +
                        (llm.cacheInfo?.source ? '<div>Cache: <span class="text-cyan-400">' + esc(llm.cacheInfo.source) + '</span></div>' : '') +
                        (llm.exactHash ? '<div class="truncate max-w-[200px]">Hash: ' + esc(llm.exactHash) + '</div>' : '') +
                        (llm.requestId ? '<div class="truncate max-w-[180px]">ReqId: ' + esc(llm.requestId) + '</div>' : '') +
                      '</div>' +
                    '</div>'
                  ).join('')
                : '<div class="p-3 bg-slate-950 rounded-lg text-slate-500 text-center">No direct LLM calls recorded in this trace envelope.</div>') +
            '</div>' +
          '</div>' +
          '<div>' +
            '<h4 class="font-semibold text-xs text-slate-200 mb-2">Tool Executions (' + toolCalls.length + ')</h4>' +
            '<div class="space-y-2">' +
              (toolCalls.length > 0 
                ? toolCalls.map(tc => 
                    '<div class="bg-slate-950 p-2.5 rounded-lg border border-slate-800 flex items-center justify-between font-mono text-[11px]">' +
                      '<div class="flex items-center space-x-2">' +
                        '<span class="text-amber-400 font-bold">' + esc(tc.name) + '</span>' +
                        '<span class="text-slate-500">(step ' + tc.step + ')</span>' +
                      '</div>' +
                      '<div class="flex items-center space-x-3">' +
                        '<span class="' + (tc.ok ? 'text-emerald-400' : 'text-rose-400') + '">' + (tc.ok ? 'OK' : 'ERROR: ' + esc(tc.error || 'failed')) + '</span>' +
                        '<span class="text-slate-400">' + (tc.durationMs || 0) + 'ms</span>' +
                      '</div>' +
                    '</div>'
                  ).join('')
                : '<div class="p-3 bg-slate-950 rounded-lg text-slate-500 text-center">No tool turns executed.</div>') +
            '</div>' +
          '</div>' +
          '<details class="bg-slate-950 rounded-lg border border-slate-800">' +
            '<summary class="px-3 py-2 cursor-pointer text-slate-400 hover:text-white select-none text-[11px] font-medium">Raw Run Details JSON</summary>' +
            '<pre class="p-3 text-[10px] text-slate-300 overflow-x-auto whitespace-pre-wrap font-mono">' + esc(JSON.stringify(r, null, 2)) + '</pre>' +
          '</details>';

        document.getElementById('trace-detail-dialog').showModal();
      } catch (err) {
        showAlert('Error', 'Failed to inspect trace: ' + err.message);
      }
    }

    function closeTraceDetail() {
      document.getElementById('trace-detail-dialog').close();
    }

    function eventLevelBadge(level) {
      if (level === 'error') return 'bg-rose-500/10 text-rose-400 border-rose-500/20';
      if (level === 'warn') return 'bg-amber-500/10 text-amber-400 border-amber-500/20';
      if (level === 'debug') return 'bg-slate-500/10 text-slate-400 border-slate-500/20';
      return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
    }

    function runStatusBadge(status) {
      if (status === 'completed') return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
      if (status === 'failed' || status === 'error') return 'bg-rose-500/10 text-rose-400 border-rose-500/20';
      if (status === 'running') return 'bg-amber-500/10 text-amber-400 border-amber-500/20 animate-pulse';
      if (status === 'rolled_back') return 'bg-purple-500/10 text-purple-400 border-purple-500/20';
      return 'bg-slate-800 text-slate-300 border-slate-700';
    }

    function formatRunDuration(startedAt, finishedAt) {
      if (!startedAt || !finishedAt) return '—';
      const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
      if (isNaN(ms) || ms < 0) return '—';
      return (ms / 1000).toFixed(1) + 's';
    }

    async function loadTriageRuns() {
      const tenant = currentTenant();
      try {
        document.getElementById('runs-tenant-label').textContent = tenant;
        const res = await fetch('/api/triage/runs?tenant=' + encodeURIComponent(tenant) + '&limit=25');
        const data = await res.json();
        currentRuns = data.runs || [];

        const tbody = document.getElementById('triage-runs-table-body');
        if (currentRuns.length === 0) {
          tbody.innerHTML = '<tr><td colspan="8" class="px-4 py-8 text-center text-slate-500">No runs recorded yet. Trigger a triage run to see its event history here.</td></tr>';
          return;
        }

        tbody.innerHTML = currentRuns.map(function(r, i) {
          const started = r.startedAt ? r.startedAt.slice(0, 19).replace('T', ' ') : '';
          const canRollback = !r.dryRun && r.status === 'completed' && (r.totalProcessed > 0 || r.command === 'cleanupInbox');
          
          return '<tr class="hover:bg-slate-800/40 transition">' +
            '<td class="px-4 py-2.5 font-mono text-emerald-400 truncate max-w-[220px]">' + esc(r.runId) + '</td>' +
            '<td class="px-4 py-2.5"><span class="px-2 py-0.5 rounded text-[11px] font-medium border ' + runStatusBadge(r.status) + '">' + esc(r.status || 'unknown') + '</span></td>' +
            '<td class="px-4 py-2.5 font-mono text-slate-300">' + (r.totalScanned || 0) + '</td>' +
            '<td class="px-4 py-2.5 font-mono text-slate-300">' + (r.totalProcessed || 0) + '</td>' +
            '<td class="px-4 py-2.5 font-mono text-slate-300">' + (r.totalTokens ? r.totalTokens.toLocaleString() : '—') + '</td>' +
            '<td class="px-4 py-2.5 font-mono text-slate-300">' + formatRunDuration(r.startedAt, r.finishedAt) + '</td>' +
            '<td class="px-4 py-2.5 text-slate-500 font-mono text-[11px]">' + esc(started) + '</td>' +
            '<td class="px-4 py-2.5 flex items-center space-x-1.5">' +
              '<button onclick="viewRunEvents(' + i + ')" class="text-xs px-2 py-1 rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 hover:bg-emerald-500/20 transition">Events</button>' +
              (canRollback ? '<button onclick="rollbackRunAt(' + i + ')" class="text-xs px-2 py-1 rounded-md bg-rose-500/10 text-rose-400 border border-rose-500/20 hover:bg-rose-500/20 transition">Rollback Run</button>' : '') +
            '</td>' +
          '</tr>';
        }).join('');
      } catch (err) {
        console.error('Failed to load triage runs:', err);
      }
    }

    async function viewRunEvents(idx) {
      const run = currentRuns[idx];
      if (!run) return;
      const runId = run.runId;
      const tenant = currentTenant();

      const viewer = document.getElementById('event-viewer');
      viewer.classList.remove('hidden');
      document.getElementById('event-viewer-run').textContent = runId;
      document.getElementById('event-timeline').innerHTML = '<div class="px-4 py-6 text-center text-slate-500 text-xs">Loading events...</div>';

      try {
        const url = '/api/triage/runs/' + encodeURIComponent(runId) + '/events?tenant=' + encodeURIComponent(tenant) + '&includeDescendants=1&limit=500';
        const res = await fetch(url);
        const data = await res.json();
        const events = data.events || [];

        if (events.length === 0) {
          document.getElementById('event-timeline').innerHTML = '<div class="px-4 py-6 text-center text-slate-500 text-xs">No events persisted for this run.</div>';
          return;
        }
        document.getElementById('event-timeline').innerHTML = events.map(renderEventRow).join('');
      } catch (err) {
        document.getElementById('event-timeline').innerHTML = '<div class="px-4 py-6 text-center text-rose-400 text-xs">Failed to load events: ' + esc(err.message) + '</div>';
      }
    }

    function renderEventRow(e) {
      const time = (e.ts || '').slice(11, 23);
      const dataJson = JSON.stringify(e.data || {}, null, 2);
      const summary = e.data ? (e.data.summary || e.data.error || '') : '';
      return '<div class="flex items-start gap-3 px-4 py-2.5 hover:bg-slate-800/40 transition text-xs">' +
        '<span class="font-mono text-slate-500 whitespace-nowrap pt-0.5">' + esc(time) + '</span>' +
        '<span class="px-1.5 py-0.5 rounded text-[10px] font-medium border whitespace-nowrap ' + eventLevelBadge(e.level) + '">' + esc(e.level) + '</span>' +
        '<span class="font-mono text-slate-200 whitespace-nowrap">' + esc(e.type) + '</span>' +
        '<span class="font-mono text-slate-500 truncate max-w-[180px]">' + esc(e.runId) + '</span>' +
        (summary ? '<span class="text-slate-400 truncate hidden md:inline">' + esc(summary) + '</span>' : '') +
        '<details class="ml-auto shrink-0">' +
          '<summary class="cursor-pointer text-slate-500 hover:text-slate-300 select-none">data</summary>' +
          '<pre class="mt-1 p-2 bg-slate-950 rounded-md border border-slate-800 text-[10px] text-slate-300 overflow-x-auto max-w-2xl whitespace-pre-wrap font-mono">' + esc(dataJson) + '</pre>' +
        '</details>' +
      '</div>';
    }

    function closeEventViewer() {
      document.getElementById('event-viewer').classList.add('hidden');
    }

    // ---- Live Event Stream (SSE) ----
    function setSseState(state) {
      const dot = document.getElementById('sse-dot');
      const status = document.getElementById('sse-status');
      if (!dot || !status) return;
      if (state === 'live') {
        dot.className = 'w-2 h-2 rounded-full bg-emerald-400';
        status.textContent = 'live';
      } else if (state === 'connecting') {
        dot.className = 'w-2 h-2 rounded-full bg-amber-400 animate-pulse';
        status.textContent = 'connecting...';
      } else {
        dot.className = 'w-2 h-2 rounded-full bg-slate-600';
        status.textContent = 'live feed idle';
      }
    }

    function startEventStream() {
      if (eventSource) return;
      setSseState('connecting');
      const tenant = currentTenant();
      eventSource = new EventSource('/api/events/stream?tenant=' + encodeURIComponent(tenant));
      eventSource.onopen = function() { setSseState('live'); };
      eventSource.addEventListener('agent-event', function(ev) {
        let event;
        try { event = JSON.parse(ev.data); } catch { return; }
        
        // Update live feed in Observability tab
        const feed = document.getElementById('live-event-feed');
        if (feed) {
          const placeholder = feed.querySelector('.live-placeholder');
          if (placeholder) placeholder.remove();
          feed.insertAdjacentHTML('afterbegin', renderEventRow(event));
          while (feed.children.length > 50) {
            feed.removeChild(feed.lastElementChild);
          }
        }

        // Live progress updates if a triage run is active
        if (activeRunId) {
          const progressBar = document.getElementById('progress-bar');
          const progressStatus = document.getElementById('progress-status');
          const progressCounts = document.getElementById('progress-counts');

          if (event.type === 'batch.started') {
            const b = event.data?.batchNumber || 1;
            progressBar.style.width = Math.min(20 + b * 20, 85) + '%';
            progressStatus.textContent = 'Processing classification batch ' + b + '...';
          } else if (event.type === 'llm.call') {
            progressStatus.textContent = 'Model classified batch (' + (event.data?.model || 'model') + ')';
          } else if (event.type === 'rate_limit.backoff') {
            progressBar.className = 'bg-amber-500 h-1.5 rounded-full transition-all duration-300 w-full animate-pulse';
            progressStatus.textContent = 'Rate limit encountered: backing off for ' + (event.data?.delayMs || 1000) + 'ms...';
            progressStatus.className = 'font-medium text-amber-400';
          }
        }
      });
      eventSource.onerror = function() { setSseState('connecting'); };
    }

    function stopEventStream() {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      setSseState('idle');
    }

    async function onTenantChange() {
      const select = document.getElementById('tenant-select');
      if (select) select.dataset.userSelected = '1';
      const accountId = currentTenant();
      activeCategory = '';
      triagePage = 1;
      updateAccountDisplay();

      try {
        await fetch('/api/accounts/select', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId })
        });
      } catch (err) {
        console.error('Failed to persist selected account:', err);
      }

      loadStatus();
      loadTriageData();
      loadTriageRuns();
      closeEventViewer();
      // Reconnect SSE stream for newly selected account
      stopEventStream();
      startEventStream();
      loadOrphans();
    }

    function openAddAccountDialog() {
      const dialog = document.getElementById('add-account-dialog');
      const statusEl = document.getElementById('add-account-status');
      const idInput = document.getElementById('add-account-id');
      const labelInput = document.getElementById('add-account-label');
      if (idInput) idInput.value = '';
      if (labelInput) labelInput.value = '';
      if (statusEl) {
        statusEl.classList.add('hidden');
        statusEl.innerHTML = '';
      }
      if (!oauthClientConfigured && statusEl) {
        statusEl.className = 'p-3 rounded-lg border text-xs leading-relaxed bg-amber-500/10 border-amber-500/20 text-amber-300';
        statusEl.innerHTML = 'GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET are not set in <code class="font-mono">.env</code>. Add them first or run <code class="font-mono">npm run auth:gmail -- --account=work</code>.';
        statusEl.classList.remove('hidden');
      }
      dialog.returnValue = '';
      dialog.showModal();
    }

    function closeAddAccountDialog() {
      const dialog = document.getElementById('add-account-dialog');
      dialog.returnValue = '';
      dialog.close();
    }

    async function submitAddAccount(e) {
      e.preventDefault();
      const accountId = document.getElementById('add-account-id').value.trim();
      const label = document.getElementById('add-account-label').value.trim();
      const statusEl = document.getElementById('add-account-status');
      const btn = document.getElementById('btn-authorize-google');

      btn.disabled = true;
      btn.textContent = 'Preparing OAuth...';

      try {
        const res = await fetch('/api/accounts/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountId: accountId || undefined,
            label: label || undefined
          })
        });
        const data = await res.json();
        if (!data.ok || !data.authUrl) {
          statusEl.className = 'p-3 rounded-lg border text-xs leading-relaxed bg-rose-500/10 border-rose-500/20 text-rose-300';
          statusEl.textContent = data.error || 'Could not start Google OAuth flow.';
          statusEl.classList.remove('hidden');
          return;
        }

        const popup = window.open(data.authUrl, 'gmail_oauth_popup', 'width=600,height=720');
        statusEl.className = 'p-3 rounded-lg border text-xs leading-relaxed bg-emerald-500/10 border-emerald-500/20 text-emerald-300';
        statusEl.innerHTML =
          'Complete sign-in in the Google popup window. ' +
          '<a href="' + esc(data.authUrl) + '" target="_blank" rel="noopener" class="underline text-emerald-200 font-semibold">Click here if the popup was blocked</a>.';
        statusEl.classList.remove('hidden');
        if (!popup) {
          window.open(data.authUrl, '_blank', 'noopener');
        }
      } catch (err) {
        statusEl.className = 'p-3 rounded-lg border text-xs leading-relaxed bg-rose-500/10 border-rose-500/20 text-rose-300';
        statusEl.textContent = 'Network error: ' + err.message;
        statusEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Authorize with Google';
      }
    }

    async function removeSelectedAccount() {
      const id = currentTenant();
      const acc = getAccountObj(id);
      if (!acc) return;
      const confirmed = await showConfirm(
        'Disconnect Gmail Account',
        'Disconnect "' + formatAccountLabel(acc) + '" from Studio?\\n\\nExisting SQLite triage history under data/' + id + ' will be preserved, and only stored OAuth tokens for this account will be removed.'
      );
      if (!confirmed) return;

      try {
        const res = await fetch('/api/accounts/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: id })
        });
        const data = await res.json();
        if (data.ok) {
          const select = document.getElementById('tenant-select');
          if (select) delete select.dataset.userSelected;
          await loadTenants();
          await loadStatus();
          await loadTriageData();
          await loadTriageRuns();
          await showAlert('Account Disconnected', 'Disconnected ' + formatAccountLabel(acc) + '.');
        } else {
          await showAlert('Disconnect Failed', data.error || 'Could not remove account.');
        }
      } catch (err) {
        await showAlert('Error', 'Network error: ' + err.message);
      }
    }

    window.addEventListener('message', async (ev) => {
      const payload = ev && ev.data;
      if (!payload || payload.type !== 'gmail-account-connected') return;
      closeAddAccountDialog();
      const select = document.getElementById('tenant-select');
      if (select && payload.accountId) {
        select.dataset.userSelected = '1';
      }
      await loadTenants();
      if (select && payload.accountId) {
        select.value = payload.accountId;
      }
      updateAccountDisplay();
      await loadStatus();
      await loadTriageData();
      await loadTriageRuns();
      stopEventStream();
      startEventStream();
      await showAlert(
        'Gmail Account Connected',
        'Connected ' + (payload.emailAddress || payload.accountId) + ' (' + payload.accountId + '). The classifier will now run on this mailbox.'
      );
    });

    // ---- Orphaned Runs (detection read-only; reaping explicit) ----
    let currentOrphans = [];

    function orphanCutoffHours() {
      return parseInt(document.getElementById('orphan-cutoff').value, 10) || 24;
    }

    function setReapButtonState() {
      const btn = document.getElementById('btn-reap-orphans');
      if (currentOrphans.length > 0) {
        btn.disabled = false;
        btn.textContent = 'Reap ' + currentOrphans.length + ' Orphan' + (currentOrphans.length === 1 ? '' : 's');
      } else {
        btn.disabled = true;
        btn.textContent = 'Reap Selected Cutoff';
      }
    }

    async function loadOrphans() {
      const tenant = currentTenant();
      const hours = orphanCutoffHours();
      try {
        const res = await fetch('/api/triage/orphans?tenant=' + encodeURIComponent(tenant) + '&olderThanHours=' + hours);
        const data = await res.json();
        currentOrphans = data.runs || [];

        const tbody = document.getElementById('orphans-table-body');
        if (currentOrphans.length === 0) {
          tbody.innerHTML = '<tr><td colspan="4" class="px-4 py-6 text-center text-slate-500 text-xs">No orphaned runs found for this cutoff — all runs recorded a completion.</td></tr>';
          setReapButtonState();
          return;
        }

        tbody.innerHTML = currentOrphans.map(function(r) {
          const started = r.startedAt ? r.startedAt.slice(0, 19).replace('T', ' ') : '';
          return '<tr class="hover:bg-slate-800/40 transition">' +
            '<td class="px-4 py-2.5 font-mono text-amber-400 truncate max-w-[220px]">' + esc(r.runId) + '</td>' +
            '<td class="px-4 py-2.5"><span class="px-2 py-0.5 rounded text-[11px] font-medium border bg-amber-500/10 text-amber-400 border-amber-500/20 animate-pulse">running</span></td>' +
            '<td class="px-4 py-2.5 text-slate-500 font-mono text-[11px]">' + esc(started) + '</td>' +
            '<td class="px-4 py-2.5 text-slate-400 truncate max-w-xs">' + esc(r.error || '—') + '</td>' +
          '</tr>';
        }).join('');
        setReapButtonState();
      } catch (err) {
        console.error('Failed to load orphans:', err);
      }
    }

    async function reapOrphans() {
      if (currentOrphans.length === 0) return;
      const tenant = currentTenant();
      const hours = orphanCutoffHours();
      const confirmed = await showConfirm(
        'Reap Orphaned Runs',
        'Reap ' + currentOrphans.length + ' orphaned run' + (currentOrphans.length === 1 ? '' : 's') + ' for tenant "' + tenant + '"?\\n\\nThey will be marked failed (errorKind: orphaned). This cannot be undone.'
      );
      if (!confirmed) return;

      try {
        const res = await fetch('/api/triage/orphans/reap', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenantId: tenant, olderThanHours: hours })
        });
        const data = await res.json();
        if (!data.ok) {
          await showAlert('Reap Failed', data.error || 'Unknown error');
          return;
        }
        loadOrphans();
        loadTriageRuns();
      } catch (err) {
        await showAlert('Error', 'Network error during reap: ' + err.message);
      }
    }

    // Initialize on load
    loadTenants().then(() => {
      loadStatus();
      loadSchedulerStatus();
      loadTriageData();
      startEventStream();
    });
  </script>
</body>
</html>`;
}
