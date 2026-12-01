<script setup lang="ts">
/**
 * 系统设置。
 *
 * 表单完全由服务端下发的 `items` 驱动：分组、控件类型、取值范围、生效方式都来自接口，
 * 前端不维护第二份键名清单，避免「界面能改但服务端不认」。
 * 只有真正改动过的项才会进入 PATCH，减少无意义写入。
 */
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import QRCode from 'qrcode'
import { Check, Download, QrCode, RotateCcw, Save, Trash2 } from '@lucide/vue'
import type {
  ProxyDto,
  SettingEffect,
  SettingGroup,
  SystemSettingItemDto,
  SystemSettingsDto,
} from '@webcrawler/shared'
import { fetchSettings, updateSettings } from '@/api/settings'
import {
  createDatabase,
  deleteExport,
  exportDatabase,
  fetchDatabases,
  fetchExports,
  selectDatabase,
} from '@/api/system'
import type { DatabaseListPayload, ExportFileDto, ExportListPayload } from '@/api/types'
import { listProxies } from '@/api/proxies'
import { errorMessage } from '@/api/client'
import { useAsyncState } from '@/composables/useAsyncState'
import { useAppStore } from '@/stores/app'
import PageHeader from '@/components/common/PageHeader.vue'
import LoadingState from '@/components/common/LoadingState.vue'
import ErrorState from '@/components/common/ErrorState.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'

const app = useAppStore()

const GROUP_LABEL: Record<SettingGroup, string> = {
  request: '请求默认值',
  task: '任务与调度',
  article: '文章入库',
  browser: '浏览器采集',
  log: '日志',
  system: '系统',
}

const GROUP_ORDER: SettingGroup[] = ['request', 'task', 'article', 'browser', 'log', 'system']

/** 时区下拉的常用候选；允许用户自己输入任意 IANA 名称。 */
const TIMEZONE_OPTIONS = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles',
]

const EFFECT_LABEL: Record<SettingEffect, string> = {
  immediate: '立即生效',
  'new-task': '新建任务生效',
  restart: '重启后生效',
  readonly: '只读',
}

const EFFECT_TONE: Record<SettingEffect, string> = {
  immediate: 'success',
  'new-task': 'info',
  restart: 'warning',
  readonly: 'neutral',
}

const settings = useAsyncState<SystemSettingsDto>(() => fetchSettings())
const databases = useAsyncState<DatabaseListPayload>(() => fetchDatabases())

const selectedDb = ref('')
const dbConfirmVisible = ref(false)
const dbSwitching = ref(false)
const newDbName = ref('')
const dbCreating = ref(false)

watch(
  () => databases.data.value,
  (data) => {
    if (data) selectedDb.value = data.selectedName ?? ''
  },
  { immediate: true },
)

const dbLocked = computed(() => databases.data.value?.locked ?? false)
const dbUnchanged = computed(
  () => !selectedDb.value || selectedDb.value === databases.data.value?.selectedName,
)

const form = reactive<Record<string, string | number | boolean | null>>({})
const original = ref<Record<string, string | number | boolean | null>>({})
const saving = ref(false)
const proxies = ref<ProxyDto[]>([])

const itemMap = computed(
  () => new Map((settings.data.value?.items ?? []).map((item) => [item.key, item])),
)

/**
 * 用接口返回值重置表单与基线。
 *
 * 控件值统一成「输入框能直接吃的形态」：数字控件存 number、开关存 boolean、
 * 下拉存 string（空串表示未设置），否则 el-select 拿 number 去匹配 string 选项会选不中。
 */
function hydrate(data: SystemSettingsDto): void {
  const next: Record<string, string | number | boolean | null> = {}
  for (const item of data.items) {
    if (item.control === 'number') next[item.key] = item.value === null ? null : Number(item.value)
    else if (item.control === 'switch') next[item.key] = Boolean(item.value)
    else next[item.key] = item.value === null || item.value === undefined ? '' : String(item.value)
  }
  Object.keys(form).forEach((key) => delete form[key])
  Object.assign(form, next)
  original.value = { ...next }
}

/** 把表单值还原成接口期望的类型。 */
function toPayload(key: string): string | number | boolean | null {
  const control = itemMap.value.get(key)?.control ?? 'text'
  const value = form[key]
  if (control === 'number') return value === null || value === '' ? null : Number(value)
  if (control === 'switch') return Boolean(value)
  if (control === 'proxy') return value === null || value === '' ? null : Number(value)
  return value === null || value === '' ? null : String(value)
}

watch(() => settings.data.value, (data) => { if (data) hydrate(data) }, { immediate: true })

const grouped = computed<Array<{ group: SettingGroup; label: string; items: SystemSettingItemDto[] }>>(() => {
  const items = settings.data.value?.items ?? []
  return GROUP_ORDER.map((group) => ({
    group,
    label: GROUP_LABEL[group],
    items: items.filter((item) => item.group === group),
  })).filter((entry) => entry.items.length > 0)
})

/** 与基线不同的键。 */
const dirtyKeys = computed(() =>
  Object.keys(form).filter((key) => JSON.stringify(form[key]) !== JSON.stringify(original.value[key])),
)

const readonly = computed(() => settings.data.value?.readonly ?? null)

const proxyOptions = computed(() =>
  proxies.value.map((proxy) => ({
    label: `${proxy.name || proxy.host} · ${proxy.type}://${proxy.host}:${proxy.port}`,
    value: String(proxy.id),
  })),
)

const updatedAt = computed(() => {
  const value = settings.data.value?.updatedAt
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
})

function controlOptions(item: SystemSettingItemDto): Array<{ label: string; value: string }> {
  if (item.control === 'proxy') return [{ label: '不使用默认代理（直连）', value: '' }, ...proxyOptions.value]
  return item.options ?? []
}

async function save(): Promise<void> {
  if (dirtyKeys.value.length === 0) {
    ElMessage.info('没有需要保存的改动')
    return
  }
  const patch: Record<string, string | number | boolean | null> = {}
  for (const key of dirtyKeys.value) patch[key] = toPayload(key)

  saving.value = true
  try {
    const result = await updateSettings(patch)
    hydrate(result)
    app.bumpDataVersion()
    ElMessage.success(
      result.applied.length
        ? `已保存，${result.applied.length} 项立即生效`
        : '已保存，将在新建任务或重启后生效',
    )
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    saving.value = false
  }
}

function resetForm(): void {
  Object.assign(form, original.value)
}

async function loadProxies(): Promise<void> {
  try {
    const page = await listProxies({ pageSize: 100 })
    proxies.value = page.items
  } catch {
    proxies.value = []
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 新建库：自动补 .db 后缀；创建后刷新列表并预选新库，切换仍需用户确认。 */
async function createDb(): Promise<void> {
  let name = newDbName.value.trim()
  if (!name) {
    ElMessage.warning('请输入数据库名称')
    return
  }
  if (!/\.(db|sqlite|sqlite3)$/i.test(name)) name += '.db'

  dbCreating.value = true
  try {
    const result = await createDatabase(name)
    newDbName.value = ''
    await databases.run()
    await nextTick()
    selectedDb.value = result.name
    ElMessage.success(`已创建 ${result.name}，确认切换并重启后生效`)
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    dbCreating.value = false
  }
}

async function confirmDatabaseSwitch(): Promise<void> {
  if (!selectedDb.value || dbUnchanged.value) return
  dbSwitching.value = true
  try {
    const result = await selectDatabase(selectedDb.value)
    if (!result.changed) {
      ElMessage.info('已经是当前数据库')
    } else if (result.restartScheduled) {
      ElMessage.success('已切换数据库，服务正在重启，页面稍后自动刷新')
      setTimeout(() => window.location.reload(), 2500)
    } else {
      ElMessage.warning('指针已保存，请手动重启服务端后生效')
      await Promise.all([databases.run(), settings.run()])
    }
    dbConfirmVisible.value = false
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    dbSwitching.value = false
  }
}

/* ------------------------- 数据导出（手机扫码下载） ------------------------- */

const exportDrawerVisible = ref(false)
const exportList = useAsyncState<ExportListPayload>(() => fetchExports())
const exportSource = ref('')
const exporting = ref(false)
const exportBase = ref('')

const qrVisible = ref(false)
const qrLoading = ref(false)
const qrDataUrl = ref('')
const qrUrl = ref('')
const qrFile = ref<ExportFileDto | null>(null)

const exportFiles = computed(() => exportList.data.value?.files ?? [])
const minContentLength = computed(() => exportList.data.value?.minContentLength ?? 50)
const lanReachable = computed(() => exportList.data.value?.lanReachable ?? true)

/** 当前页面的对外地址；部署到域名/反向代理后，它就是要给手机用的地址。 */
const pageOrigin = window.location.origin
const isLoopbackOrigin = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(pageOrigin)

/**
 * 可选基础地址：
 * 1. 页面访问地址（location.origin）——域名部署时就是对外地址；
 * 2. 服务端探测到的网卡地址——局域网直连用。
 * 两者重复时只保留第一条，避免下拉框里出现两个一样的地址。
 */
const baseOptions = computed(() => {
  const options = [
    { value: pageOrigin, label: `${pageOrigin}（当前访问地址）` },
    ...(exportList.data.value?.addresses ?? []).map((address) => ({ value: address, label: address })),
  ]
  return options.filter((item, index) => options.findIndex((other) => other.value === item.value) === index)
})

/** 当前选中的下载地址是否为回环地址（手机访问不到）。 */
const isLoopbackBase = computed(() =>
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(exportBase.value || pageOrigin),
)

/**
 * 默认地址：以域名/局域网 IP 打开页面时用页面地址（部署到域名后无需再改）；
 * 以 localhost 打开时退回第一条网卡地址，否则二维码手机扫不了。
 */
function pickBase(): string {
  if (!isLoopbackOrigin) return pageOrigin
  const list = exportList.data.value?.addresses ?? []
  return list[0] ?? pageOrigin
}

watch(
  () => databases.data.value?.files,
  (files) => {
    if (!exportSource.value && files?.length) exportSource.value = files[0]?.name ?? ''
  },
  { immediate: true },
)

async function openExportDrawer(): Promise<void> {
  exportDrawerVisible.value = true
  await exportList.run()
  exportBase.value = pickBase()
  if (!exportSource.value) exportSource.value = databases.data.value?.files[0]?.name ?? ''
}

/** 清洗并导出：只保留 article/site/category，清空 rawHtml，剔除空壳文章。 */
async function runExport(): Promise<void> {
  if (!exportSource.value) {
    ElMessage.warning('请先选择要导出的数据库')
    return
  }
  exporting.value = true
  try {
    const result = await exportDatabase(exportSource.value)
    await exportList.run()
    exportBase.value = pickBase()
    const extra = result.removedArticles ? `，剔除 ${result.removedArticles} 篇空壳` : ''
    ElMessage.success(
      `已导出 ${result.name}（${formatSize(result.size)}，${result.articleCount} 篇${extra}）`,
    )
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    exporting.value = false
  }
}

async function removeExport(file: ExportFileDto): Promise<void> {
  try {
    await ElMessageBox.confirm(`确定删除导出文件 ${file.name}？`, '删除文件', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  try {
    await deleteExport(file.name)
    await exportList.run()
    ElMessage.success('已删除')
  } catch (error) {
    ElMessage.error(errorMessage(error))
  }
}

/** 点击行内「二维码」：用当前地址实时生成。 */
async function showQr(file: ExportFileDto): Promise<void> {
  qrFile.value = file
  qrVisible.value = true
  await buildQr()
}

/** 重新生成：地址或文件名变化后重画，不复用旧图。 */
async function buildQr(): Promise<void> {
  if (!qrFile.value) return
  qrLoading.value = true
  try {
    const base = exportBase.value || pickBase()
    const url = `${base}${qrFile.value.url}`
    qrUrl.value = url
    qrDataUrl.value = await QRCode.toDataURL(url, {
      width: 320,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#1f2a26', light: '#ffffff' },
    })
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    qrLoading.value = false
  }
}

async function copyQrUrl(): Promise<void> {
  try {
    await navigator.clipboard.writeText(qrUrl.value)
    ElMessage.success('链接已复制')
  } catch {
    ElMessage.warning('复制失败，请手动选中链接复制')
  }
}

function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
}

void loadProxies()
void databases.run()
</script>

<template>
  <div class="view">
    <PageHeader title="系统设置" description="这里的修改会直接作用到运行时；敏感配置（如代理密码）不会明文回显。">
      <template #actions>
        <el-button :disabled="dirtyKeys.length === 0" @click="resetForm">
          <RotateCcw :size="14" />
          <span>撤销改动</span>
        </el-button>
        <el-button type="primary" :loading="saving" :disabled="dirtyKeys.length === 0" @click="save">
          <Save :size="14" />
          <span>保存{{ dirtyKeys.length ? `（${dirtyKeys.length}）` : '' }}</span>
        </el-button>
      </template>
    </PageHeader>

    <ErrorState v-if="settings.error.value" :message="settings.error.value" @retry="settings.run()" />
    <LoadingState v-else-if="settings.loading.value && !settings.data.value" :rows="6" />

    <template v-else-if="settings.data.value">
      <!-- 只读运行信息 -->
      <section v-if="readonly" class="wb-card readonly-card">
        <div class="readonly-card__head">
          <h2 class="section-title">运行信息</h2>
          <span class="readonly-card__meta">最近保存：{{ updatedAt }}</span>
        </div>
        <dl class="wb-kv readonly-grid">
          <dt>版本</dt>
          <dd class="wb-mono">{{ readonly.version }}</dd>
          <dt>环境</dt>
          <dd>{{ readonly.env }}</dd>
          <dt>Node</dt>
          <dd class="wb-mono">{{ readonly.node }}</dd>
          <dt>平台</dt>
          <dd>{{ readonly.platform }}</dd>
          <dt>数据库</dt>
          <dd class="wb-mono">{{ readonly.databaseFile }}</dd>
          <dt>Schema 版本</dt>
          <dd>{{ readonly.schemaVersion }}</dd>
          <dt>运行时长</dt>
          <dd>{{ formatUptime(readonly.uptimeSeconds) }}</dd>
          <dt>系统时区</dt>
          <dd class="wb-mono">{{ readonly.systemTimeZone }}</dd>
          <dt>生效时区</dt>
          <dd class="wb-mono">{{ readonly.activeTimeZone }}</dd>
          <dt>代理密钥</dt>
          <dd>{{ readonly.proxySecretConfigured ? '已配置' : '未配置（使用内置密钥）' }}</dd>
        </dl>
      </section>

      <!-- 数据库文件 -->
      <section v-if="databases.data.value" class="wb-card database-card">
        <div class="readonly-card__head">
          <h2 class="section-title">数据库文件</h2>
          <div class="database-head__right">
            <span class="readonly-card__meta">数据目录中的 .db / .sqlite 文件</span>
            <el-button type="primary" plain size="small" @click="openExportDrawer">
              <Download :size="14" />
              导出数据
            </el-button>
          </div>
        </div>
        
        <div class="database-actions">
            <div class="database-create">
                <el-input
                    v-model="newDbName"
                    placeholder="新数据库名称，如 archive.db"
                    style="width: 260px"
                    :disabled="dbLocked || dbCreating"
                    @keyup.enter="createDb"
                />
                <el-button :loading="dbCreating" :disabled="dbLocked || dbCreating" style="width:120px;" @click="createDb">
                    新建数据库
                </el-button>
            </div>
            <div class="database-switch">
                <el-select
                    v-model="selectedDb"
                    :disabled="dbLocked || dbSwitching"
                    placeholder="选择数据库"
                    style="width: 320px"
                >
                    <el-option
                    v-for="file in databases.data.value.files"
                    :key="file.name"
                    :label="file.name"
                    :value="file.name"
                    >
                    <span>{{ file.name }}</span>
                    <span class="wb-muted"> · {{ formatSize(file.size) }}</span>
                    </el-option>
                </el-select>
                <el-button
                    type="primary"
                    :disabled="dbLocked || dbUnchanged || dbSwitching"
                    @click="dbConfirmVisible = true"
                    style="width:120px;"
                >
                    切换数据库
                </el-button>
                <span v-if="dbLocked" class="wb-muted">
                    当前由 DATABASE_FILE 环境变量指定，无法在界面切换
                </span>
            </div>
        </div>
        
        <p class="db-note wb-muted">
          新建的库会带上完整表结构，创建后可在列表中选择；切换只写入指针文件，服务重启后生效。
          正在采集、调度或捕获调试数据时无法切换。
        </p>
      </section>

      <!-- 设置分组 -->
      <section v-for="entry in grouped" :key="entry.group" class="wb-card">
        <h2 class="section-title">{{ entry.label }}</h2>
        <div class="setting-list">
          <div v-for="item in entry.items" :key="item.key" class="setting-item">
            <div class="setting-item__label">
              <span class="setting-item__name">{{ item.label }}</span>
              <span class="setting-item__key wb-mono">{{ item.key }}</span>
            </div>

            <div class="setting-item__control">
              <el-input-number
                v-if="item.control === 'number'"
                :model-value="form[item.key] === null ? undefined : Number(form[item.key])"
                :min="item.min ?? 0"
                :max="item.max ?? 999999"
                :step="item.key.endsWith('Ms') ? 100 : 1"
                controls-position="right"
                style="width: 160px"
                @update:model-value="(value: number | undefined) => (form[item.key] = value ?? null)"
              />
              <span v-if="item.control === 'number' && item.unit" class="setting-item__unit">{{ item.unit }}</span>

              <el-switch
                v-else-if="item.control === 'switch'"
                :model-value="Boolean(form[item.key])"
                @update:model-value="(value: unknown) => (form[item.key] = Boolean(value))"
              />

              <el-select
                v-else-if="item.key === 'system.timezone'"
                :model-value="String(form[item.key] ?? '')"
                filterable
                allow-create
                default-first-option
                placeholder="留空则跟随系统时区"
                style="width: 240px"
                @update:model-value="(value: unknown) => (form[item.key] = value === undefined || value === null ? '' : String(value))"
              >
                <el-option label="跟随系统时区" value="" />
                <el-option v-for="zone in TIMEZONE_OPTIONS" :key="zone" :label="zone" :value="zone" />
              </el-select>

              <el-select
                v-else-if="item.control === 'select' || item.control === 'proxy'"
                :model-value="form[item.key] === null ? '' : String(form[item.key])"
                :placeholder="item.control === 'proxy' ? '不使用默认代理' : '请选择'"
                clearable
                style="width: 240px"
                @update:model-value="(value: unknown) => (form[item.key] = value === undefined || value === null ? '' : String(value))"
              >
                <el-option
                  v-for="option in controlOptions(item)"
                  :key="option.value"
                  :label="option.label"
                  :value="option.value"
                />
              </el-select>

              <el-input
                v-else
                :model-value="form[item.key] === null ? '' : String(form[item.key])"
                :disabled="!item.editable"
                :placeholder="item.defaultValue ? `默认：${item.defaultValue}` : '未设置'"
                style="width: 240px"
                @update:model-value="(value: string) => (form[item.key] = value)"
              />
            </div>

            <div class="setting-item__meta">
              <span class="effect-tag" :class="`is-${EFFECT_TONE[item.effect]}`">
                <Check :size="11" />
                {{ EFFECT_LABEL[item.effect] }}
              </span>
              <span class="setting-item__desc">{{ item.description }}</span>
              <span class="setting-item__default wb-muted">
                默认：{{ item.defaultValue === null || item.defaultValue === '' ? '未设置' : item.defaultValue }}
              </span>
            </div>
          </div>
        </div>
      </section>

      <EmptyState
        v-if="grouped.length === 0"
        title="没有可编辑的设置项"
        description="服务端未下发任何设置项，请检查后端版本"
      />

      <p class="footnote">
        说明：只有白名单内的键可以修改，未知键会被服务端直接拒绝（400）。代理密码保存在代理管理中并加密存储，
        这里只能选择默认代理，不会返回任何密码明文。
      </p>
    </template>

    <ConfirmDialog
      v-model="dbConfirmVisible"
      title="切换数据库"
      confirm-text="切换数据库"
      :loading="dbSwitching"
      @confirm="confirmDatabaseSwitch"
    >
      <p class="wb-secondary">将当前数据库切换为：</p>
      <p class="db-target wb-mono">{{ selectedDb }}</p>
      <p class="wb-secondary">指针文件会立即更新，服务重启后新库才会生效。</p>
    </ConfirmDialog>

    <!-- 数据导出：清洗后落到 resources/database，由静态托管，手机扫码直接下载 -->
    <el-drawer
      v-model="exportDrawerVisible"
      title="数据导出"
      size="760px"
      append-to-body
    >
      <div class="export-toolbar">
        <el-select
          v-model="exportSource"
          placeholder="选择要导出的数据库"
          filterable
          class="export-source"
        >
          <el-option
            v-for="file in databases.data.value?.files ?? []"
            :key="file.name"
            :label="file.name"
            :value="file.name"
          >
            <span>{{ file.name }}</span>
            <span class="wb-muted"> · {{ formatSize(file.size) }}</span>
          </el-option>
        </el-select>
        <el-button
          type="primary"
          :loading="exporting"
          :disabled="!exportSource || exporting"
          @click="runExport"
        >
          导出数据
        </el-button>
      </div>

      <p class="export-hint wb-muted">
        清洗规则：只保留 <code>article</code> / <code>site</code> / <code>category</code>；清空
        <code>rawHtml</code>；剔除正文少于 {{ minContentLength }} 字的空壳文章；导出前执行
        <code>VACUUM</code> 并落回非 WAL 模式。文件名为「原文件名-日期.db」。
      </p>

      <el-alert
        v-if="isLoopbackBase"
        type="warning"
        :closable="false"
        show-icon
        title="当前下载地址是本机回环地址，手机访问不到"
        :description="
          lanReachable
            ? '请从下拉框换成本机网卡地址，或把页面部署到域名后使用「当前访问地址」。'
            : '服务只监听本机地址，请以 HOST=0.0.0.0 启动，或改用局域网 IP / 域名访问本页面。'
        "
        class="export-alert"
      />

      <div class="export-address">
        <span class="export-address__label">下载地址</span>
        <el-select v-model="exportBase" size="small" class="export-address__select" @change="qrVisible && buildQr()">
          <el-option
            v-for="item in baseOptions"
            :key="item.value"
            :label="item.label"
            :value="item.value"
          />
        </el-select>
      </div>

      <el-table v-loading="exportList.loading.value" :data="exportFiles" class="export-table" empty-text="还没有导出文件">
        <el-table-column prop="name" label="文件" min-width="240">
          <template #default="{ row }">
            <span class="wb-mono">{{ row.name }}</span>
          </template>
        </el-table-column>
        <el-table-column label="大小" width="100">
          <template #default="{ row }">{{ formatSize(row.size) }}</template>
        </el-table-column>
        <el-table-column label="生成时间" width="150">
          <template #default="{ row }">{{ formatDateTime(row.modifiedAt) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="180" align="right">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click="showQr(row)">
              <QrCode :size="14" />
              二维码
            </el-button>
            <el-button size="small" text type="danger" @click="removeExport(row)">
              <Trash2 :size="14" />
              删除
            </el-button>
          </template>
        </el-table-column>
      </el-table>

      <p class="export-footnote wb-muted">
        手机扫码后直接下载该文件，用拾页打开即可导入。同一天重复导出会覆盖同名文件。
      </p>
    </el-drawer>

    <el-dialog v-model="qrVisible" title="扫码下载" width="400px" append-to-body>
      <div class="qr-box" v-loading="qrLoading">
        <img v-if="qrDataUrl" :src="qrDataUrl" class="qr-image" alt="下载二维码" />
        <p class="qr-file wb-mono">{{ qrFile?.name }}</p>
        <p class="qr-url wb-mono">{{ qrUrl }}</p>
      </div>
      <template #footer>
        <el-button :loading="qrLoading" @click="buildQr">
          <RotateCcw :size="14" />
          重新生成
        </el-button>
        <el-button type="primary" @click="copyQrUrl">复制链接</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.view {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.section-title {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.2px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--wb-border);
  margin-bottom: 4px;
}

.readonly-card__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.readonly-card__head .section-title {
  flex: 1;
  padding-bottom: 10px;
  margin-bottom: 0;
}

.readonly-card__meta {
  font-size: 12px;
  color: var(--wb-text-muted);
}

.readonly-grid {
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr) 88px minmax(0, 1fr);
  gap: 10px 16px;
  font-size: 13px;
  margin-top: 12px;
}

@media (max-width: 820px) {
  .readonly-grid {
    grid-template-columns: 88px minmax(0, 1fr);
  }
}

.readonly-grid dt {
  color: var(--wb-text-muted);
  font-size: 12.5px;
}

.readonly-grid dd {
  word-break: break-all;
}

/*
 * 数据库路径最长，在 4 列栅格里会被从中间硬断成两截（webcr / awler.db）。
 * 让这一对独占整行，路径能完整读完。
 */
.readonly-grid dt:nth-of-type(5) {
  grid-column: 1;
}

.readonly-grid dt:nth-of-type(5) + dd {
  grid-column: 2 / -1;
}

.database-switch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
}

.database-actions {
    display: flex;
    gap: 30px;
}
.database-create {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}

.db-note {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.6;
}

.db-target {
  font-size: 13px;
  font-weight: 500;
  word-break: break-all;
}

.setting-list {
  display: flex;
  flex-direction: column;
}

.setting-item {
  display: grid;
  grid-template-columns: 220px 300px minmax(0, 1fr);
  align-items: center;
  gap: 8px 24px;
  padding: 14px 0;
  border-top: 1px dashed var(--wb-border);
}

.setting-item:first-child {
  border-top: none;
  padding-top: 12px;
}

@media (max-width: 1100px) {
  .setting-item {
    grid-template-columns: 1fr;
    align-items: flex-start;
  }
}

.setting-item__label {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.setting-item__name {
  font-size: 13px;
  font-weight: 500;
}

.setting-item__key {
  font-size: 11px;
  color: var(--wb-text-muted);
}

.setting-item__control {
  display: flex;
  align-items: center;
  gap: 8px;
}

.setting-item__unit {
  font-size: 12px;
  color: var(--wb-text-muted);
}

.setting-item__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--wb-text-muted);
}

.setting-item__desc {
  line-height: 1.6;
}

.setting-item__default {
  font-size: 11.5px;
}

.effect-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}

.effect-tag.is-success {
  background: var(--wb-success-soft);
  color: var(--wb-success);
}
.effect-tag.is-info {
  background: var(--wb-info-soft);
  color: var(--wb-info);
}
.effect-tag.is-warning {
  background: var(--wb-warning-soft);
  color: var(--wb-warning);
}
.effect-tag.is-neutral {
  background: var(--wb-neutral-soft);
  color: var(--wb-neutral);
}

.footnote {
  font-size: 12px;
  color: var(--wb-text-muted);
  line-height: 1.8;
  padding: 0 2px 8px;
}

/* 卡片已有内边距，这里只留下说明文字的呼吸空间 */
@media (max-width: 1100px) {
  .setting-item {
    gap: 10px;
  }

  .setting-item__control :deep(.el-input-number),
  .setting-item__control :deep(.el-select),
  .setting-item__control :deep(.el-input) {
    width: 100% !important;
    max-width: 320px;
  }
}

/* ---------------- 数据导出抽屉 ---------------- */
.database-head__right {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-bottom: 10px;
}

.export-toolbar {
  display: flex;
  gap: 10px;
  margin-bottom: 10px;
}

.export-source {
  flex: 1;
  min-width: 0;
}

.export-hint {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.7;
}

.export-hint code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--wb-neutral-soft);
  font-size: 11px;
}

.export-alert {
  margin-bottom: 12px;
}

.export-address {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.export-address__label {
  font-size: 12px;
  color: var(--wb-text-muted);
  white-space: nowrap;
}

.export-address__select {
  /* 选项标签带「（当前访问地址）」后缀，宽度留够，窄屏再收缩 */
  width: 360px;
  max-width: 100%;
}

.export-table {
  width: 100%;
}

.export-footnote {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.7;
}

.qr-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  min-height: 280px;
  justify-content: center;
}

.qr-image {
  width: 240px;
  height: 240px;
  border-radius: 10px;
  border: 1px solid var(--wb-border);
  background: #fff;
}

.qr-file {
  margin: 0;
  font-size: 12px;
}

.qr-url {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  text-align: center;
  word-break: break-all;
  color: var(--wb-text-muted);
}
</style>
