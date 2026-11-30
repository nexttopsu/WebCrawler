<script setup lang="ts">
/**
 * 文章数据列表。
 *
 * 列表不返回正文（由服务端控制体积）；导出走后端流式接口，
 * 前端只负责触发下载，不在浏览器里拼大数组。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { CloudDownload, Download, Eye, FileJson, FileSpreadsheet, RefreshCw, Trash2 } from '@lucide/vue'
import type { ArticleSummaryDto, SiteDto } from '@webcrawler/shared'
import {
  collectArticleDetail,
  deleteArticle,
  deleteArticles,
  exportArticles,
  listArticles,
  type CollectDetailParams,
} from '@/api/articles'
import { listSites } from '@/api/sites'
import { errorMessage } from '@/api/client'
import { useListQuery } from '@/composables/useListQuery'
import {
  parseArticleListQuery,
  sameArticleListState,
  sameLocationQuery,
  writeArticleListQuery,
  type ArticleDetailStatus,
  type ArticleListState,
} from '@/lib/articles-query'
import { useCategoryTree } from '@/composables/useCategoryTree'
import PageHeader from '@/components/common/PageHeader.vue'
import SearchBar from '@/components/common/SearchBar.vue'
import FilterBar from '@/components/common/FilterBar.vue'
import DataTable from '@/components/common/DataTable.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import CategorySelect from '@/components/common/CategorySelect.vue'

const route = useRoute()
const router = useRouter()

/* --------------------------- 分页 / 筛选与 URL 同步 --------------------------- */

const initialState = parseArticleListQuery(route.query)

const list = useListQuery<
  ArticleSummaryDto,
  {
    keyword: string
    siteId?: number
    categoryId?: number
    detailStatus: string
    range: [string, string] | null
  }
>(
  (params) =>
    listArticles({
      page: params.page,
      pageSize: params.pageSize,
      keyword: params.keyword.trim() || undefined,
      siteId: params.siteId || undefined,
      categoryId: params.categoryId || undefined,
      detailStatus: (params.detailStatus || undefined) as 'pending' | 'collected' | 'failed' | undefined,
      createdFrom: params.range?.[0],
      createdTo: params.range?.[1],
      sort: 'createdAt',
      order: 'desc',
    }),
  { keyword: '', siteId: undefined, categoryId: undefined, detailStatus: '', range: null },
  { page: initialState.page, pageSize: initialState.pageSize, immediate: false },
)

// 首屏先恢复 URL 里的筛选条件再发请求；此时 watch 尚未注册，不会写回 URL 或重复加载。
list.filters.keyword = initialState.keyword
list.filters.siteId = initialState.siteId
list.filters.categoryId = initialState.categoryId
list.filters.detailStatus = initialState.detailStatus
list.filters.range = initialState.range
void list.load()

function currentState(): ArticleListState {
  return {
    page: list.page.value,
    pageSize: list.pageSize.value,
    keyword: list.filters.keyword,
    // el-select 清空时可能给 null，统一归一化，避免与 URL 解析出的 undefined 误判为不同
    siteId: list.filters.siteId || undefined,
    categoryId: list.filters.categoryId || undefined,
    detailStatus: (list.filters.detailStatus || '') as ArticleDetailStatus,
    range: list.filters.range,
  }
}

/** 状态 → URL：默认值不写入，无变化不导航；post 合并同一 tick 内的多次改动。 */
function syncQuery(): void {
  const next = writeArticleListQuery(route.query, currentState())
  if (sameLocationQuery(next, route.query)) return
  void router.replace({ query: next })
}

watch([list.page, list.pageSize, list.filters], syncQuery, { deep: true, flush: 'post' })

/** URL → 状态：地址栏手改 / 前进后退 / 带参跳转，批量恢复后只重查一次。 */
let restoringQuery = false
watch(
  () => route.query,
  (query) => {
    const next = parseArticleListQuery(query)
    if (sameArticleListState(next, currentState())) return
    restoringQuery = true
    list.page.value = next.page
    list.pageSize.value = next.pageSize
    list.filters.keyword = next.keyword
    list.filters.siteId = next.siteId
    list.filters.categoryId = next.categoryId
    list.filters.detailStatus = next.detailStatus
    list.filters.range = next.range
    void nextTick(() => {
      restoringQuery = false
    })
    void list.load()
  },
  { deep: true, flush: 'post' },
)

const siteOptions = ref<SiteDto[]>([])
const siteNameMap = computed(() => new Map(siteOptions.value.map((site) => [site.id, site.name])))
/** 栏目 id → 完整层级路径（「剧院动态 / 儿艺新闻」），表格归属列与筛选共用一份全量树。 */
const { pathMap: categoryPathMap, load: loadCategoryTree } = useCategoryTree()

async function loadSiteOptions(): Promise<void> {
  try {
    const page = await listSites({ pageSize: 100 })
    siteOptions.value = page.items
  } catch {
    siteOptions.value = []
  }
}

watch(
  () => list.filters.siteId,
  () => {
    // 从 URL 恢复时 siteId 与 categoryId 是一起写入的，不能把有效栏目清掉，
    // 也不必再查一次（URL → 状态那一路已经加载）
    if (restoringQuery) return
    // 切换站点后原栏目归属失效，清掉筛选；选项由 CategorySelect 自己按站点过滤。
    // 搜索统一在这里触发：el-select 的 change 比这个 watcher 先跑，
    // 在那里 search 会带着还没清掉的旧 categoryId 发请求。
    list.filters.categoryId = undefined
    list.search()
  },
)

/* -------------------------------- 选择与删除 ------------------------------- */

const selected = ref<ArticleSummaryDto[]>([])

function onSelectionChange(rows: unknown[]): void {
  selected.value = rows as ArticleSummaryDto[]
}

const deleteVisible = ref(false)
const deleteMode = ref<'single' | 'batch'>('single')
const deleteTarget = ref<ArticleSummaryDto | null>(null)
const deleteLoading = ref(false)

function askDelete(row: ArticleSummaryDto): void {
  deleteMode.value = 'single'
  deleteTarget.value = row
  deleteVisible.value = true
}

function askBatchDelete(): void {
  if (selected.value.length === 0) return
  deleteMode.value = 'batch'
  deleteTarget.value = null
  deleteVisible.value = true
}

async function confirmDelete(): Promise<void> {
  deleteLoading.value = true
  try {
    if (deleteMode.value === 'single' && deleteTarget.value) {
      await deleteArticle(deleteTarget.value.id)
      ElMessage.success('文章已删除')
    } else {
      const result = await deleteArticles(selected.value.map((row) => row.id))
      ElMessage.success(
        result.missing.length
          ? `已删除 ${result.deleted} 篇，${result.missing.length} 篇已不存在`
          : `已删除 ${result.deleted} 篇文章`,
      )
      selected.value = []
    }
    deleteVisible.value = false
    await list.load()
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    deleteLoading.value = false
  }
}

/* -------------------------------- 详情补采 -------------------------------- */

const collecting = ref(false)
const collectingId = ref<number | null>(null)

/** 选中里还需要补采的：已采集过的不重复提交 */
const collectableSelected = computed(() =>
  selected.value.filter((row) => row.detailStatus !== 'collected'),
)

async function submitCollect(payload: CollectDetailParams, singleId?: number): Promise<void> {
  if (singleId) collectingId.value = singleId
  else collecting.value = true
  try {
    const result = await collectArticleDetail(payload)
    if (result.articleCount === 0) {
      ElMessage.warning(result.errors[0] ?? '没有需要补采的文章（详情都已采集）')
      return
    }
    ElMessage.success(
      `已提交 ${result.articleCount} 篇文章的详情补采（${result.tasks.length} 个任务），进度见「采集任务」`,
    )
    if (result.errors.length > 0) ElMessage.warning(result.errors[0]!)
    await list.load()
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    collecting.value = false
    collectingId.value = null
  }
}

function collectOne(row: ArticleSummaryDto): void {
  void submitCollect({ ids: [row.id] }, row.id)
}

function collectSelected(): void {
  const ids = collectableSelected.value.map((row) => row.id)
  if (ids.length === 0) {
    ElMessage.warning('选中的文章详情都已采集，无需补采')
    return
  }
  void submitCollect({ ids })
}

/** 按当前筛选条件批量补采（忽略勾选），服务端单次最多 500 篇。 */
function collectByFilter(): void {
  if (list.filters.detailStatus === 'collected') {
    ElMessage.warning('当前筛选是「详情已采集」，没有可补采的文章')
    return
  }
  void submitCollect({
    siteId: list.filters.siteId || undefined,
    categoryId: list.filters.categoryId || undefined,
    keyword: list.filters.keyword || undefined,
    limit: 200,
  })
}

/* ---------------------------------- 导出 ---------------------------------- */

const exporting = ref<'json' | 'csv' | null>(null)

async function exportAs(format: 'json' | 'csv'): Promise<void> {
  exporting.value = format
  try {
    await exportArticles(
      {
        keyword: list.filters.keyword || undefined,
        siteId: list.filters.siteId || undefined,
        categoryId: list.filters.categoryId || undefined,
        detailStatus: (list.filters.detailStatus || undefined) as
          | 'pending'
          | 'collected'
          | 'failed'
          | undefined,
        createdFrom: list.filters.range?.[0],
        createdTo: list.filters.range?.[1],
        sort: 'createdAt',
        order: 'desc',
      },
      format,
      1000,
    )
    ElMessage.success(`已导出当前筛选结果（${format.toUpperCase()}，最多 1000 篇）`)
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    exporting.value = null
  }
}

/* --------------------------------- 展示辅助 -------------------------------- */

/** 表格里的时间：省掉年份，给固定列留出宽度。 */
function formatTableTime(value: string | null): string {
  const full = formatTime(value)
  return full.length > 10 ? full.slice(5) : full
}

function formatTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

void loadSiteOptions()
void loadCategoryTree()
</script>

<template>
  <div class="view">
    <PageHeader title="文章数据" description="采集结果按站点、栏目与时间筛选，支持导出 JSON 与 CSV。">
      <template #actions>
        <el-button
          :disabled="collectableSelected.length === 0"
          :loading="collecting"
          @click="collectSelected"
        >
          <CloudDownload :size="14" />
          <span>补采详情{{ collectableSelected.length ? `（${collectableSelected.length}）` : '' }}</span>
        </el-button>
        <el-tooltip content="按当前筛选条件，为所有「详情待采 / 详情失败」的文章批量补采（最多 200 篇）" placement="bottom">
          <el-button :loading="collecting" @click="collectByFilter">
            <span>筛选补采</span>
          </el-button>
        </el-tooltip>
        <el-button :disabled="selected.length === 0" @click="askBatchDelete">
          <Trash2 :size="14" />
          <span>批量删除{{ selected.length ? `（${selected.length}）` : '' }}</span>
        </el-button>
        <el-dropdown trigger="click">
          <el-button :loading="exporting !== null">
            <Download :size="14" />
            <span>导出</span>
          </el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item @click="exportAs('json')">
                <FileJson :size="14" />
                <span>导出 JSON</span>
              </el-dropdown-item>
              <el-dropdown-item @click="exportAs('csv')">
                <FileSpreadsheet :size="14" />
                <span>导出 CSV</span>
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button :loading="list.loading.value" @click="list.load()">
          <RefreshCw :size="14" />
        </el-button>
      </template>
    </PageHeader>

    <FilterBar :active="list.isFiltered()" @reset="list.reset()">
      <SearchBar v-model="list.filters.keyword" placeholder="搜索标题、正文或作者" :width="260" @search="list.search()" />
      <el-select
        v-model="list.filters.siteId"
        placeholder="全部网站"
        clearable
        filterable
        style="width: 170px"
      >
        <el-option v-for="site in siteOptions" :key="site.id" :label="site.name" :value="site.id" />
      </el-select>
      <CategorySelect
        v-model="list.filters.categoryId"
        :site-id="list.filters.siteId || null"
        placeholder="全部栏目"
        width="180px"
        @update:model-value="list.search()"
      />
      <el-select
        v-model="list.filters.detailStatus"
        placeholder="详情状态"
        clearable
        style="width: 130px"
        @change="list.search()"
      >
        <el-option label="详情待采集" value="pending" />
        <el-option label="详情已采集" value="collected" />
        <el-option label="详情失败" value="failed" />
      </el-select>
      <el-date-picker
        v-model="list.filters.range"
        type="datetimerange"
        value-format="YYYY-MM-DDTHH:mm:ss.SSSZ"
        start-placeholder="采集开始"
        end-placeholder="采集结束"
        style="width: 340px"
        @change="list.search()"
      />
    </FilterBar>

    <DataTable
      :rows="list.rows.value"
      :loading="list.loading.value"
      :error="list.error.value"
      :total="list.total.value"
      :page="list.page.value"
      :page-size="list.pageSize.value"
      selectable
      empty-title="还没有采集到文章"
      empty-description="先创建采集任务，成功后文章会出现在这里"
      @selection-change="onSelectionChange"
      @update:page="(value: number) => { list.setPage(value); list.load() }"
      @update:page-size="(value: number) => { list.setPageSize(value); list.load() }"
      @retry="list.load()"
      @refresh="list.load()"
    >
      <el-table-column label="标题" min-width="260">
        <template #default="{ row }">
          <div class="cell-main">
            <button class="cell-title cell-title--link" type="button" @click="router.push(`/articles/${row.id}`)">
              {{ row.title || '（无标题）' }}
            </button>
            <span v-if="row.summary" class="wb-muted cell-sub">{{ row.summary }}</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="归属" width="150">
        <template #default="{ row }">
          <div class="cell-main">
            <span>{{ siteNameMap.get(row.siteId) ?? `站点 #${row.siteId}` }}</span>
            <span class="wb-muted cell-sub">
              {{ row.categoryId ? (categoryPathMap.get(row.categoryId) ?? `栏目 #${row.categoryId}`) : '—' }}
            </span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="作者 / 文章时间" width="170">
        <template #default="{ row }">
          <div class="cell-main">
            <span>{{ row.author || '—' }}</span>
            <span class="wb-muted cell-sub">{{ formatTime(row.articleTime) }}</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="详情状态" width="88">
        <template #default="{ row }">
          <span v-if="row.detailStatus === 'collected'" class="detail-badge detail-badge--done">已采集</span>
          <el-tooltip
            v-else-if="row.detailStatus === 'pending'"
            content="详情未采集（仅列表入库）"
            placement="top"
          >
            <span class="detail-badge detail-badge--pending">详情待采</span>
          </el-tooltip>
          <el-tooltip v-else content="详情采集失败，可重试" placement="top">
            <span class="detail-badge detail-badge--failed">详情失败</span>
          </el-tooltip>
        </template>
      </el-table-column>

      <el-table-column label="采集时间" width="132">
        <template #default="{ row }">
          <span class="wb-muted">{{ formatTableTime(row.createdAt) }}</span>
        </template>
      </el-table-column>

      <el-table-column label="操作" width="232" fixed="right">
        <template #default="{ row }">
          <div class="row-actions">
            <el-button size="small" text @click="router.push(`/articles/${row.id}`)">
              <Eye :size="13" />
              详情
            </el-button>
            <el-button
              v-if="row.detailStatus !== 'collected'"
              size="small"
              text
              :loading="collectingId === row.id"
              @click="collectOne(row)"
            >
              <CloudDownload :size="13" />
              补采
            </el-button>
            <a class="wb-link" :href="row.url" target="_blank" rel="noopener noreferrer">原文</a>
            <el-button size="small" text type="danger" @click="askDelete(row)">
              <Trash2 :size="13" />
            </el-button>
          </div>
        </template>
      </el-table-column>
    </DataTable>

    <ConfirmDialog
      v-model="deleteVisible"
      :title="deleteMode === 'single' ? '删除文章' : '批量删除文章'"
      :danger="true"
      :loading="deleteLoading"
      confirm-text="删除"
      @confirm="confirmDelete"
    >
      <p v-if="deleteMode === 'single'" class="wb-secondary">{{ deleteTarget?.title || '（无标题）' }}</p>
      <p v-else class="wb-secondary">将删除选中的 {{ selected.length }} 篇文章。</p>
      <p class="wb-secondary">删除后不可恢复。</p>
    </ConfirmDialog>
  </div>
</template>

<style scoped>
.view {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.cell-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cell-title {
  font-weight: 500;
  font-size: 13px;
  text-align: left;
}

.cell-title--link {
  appearance: none;
  background: none;
  border: none;
  padding: 0;
  color: var(--wb-text);
  cursor: pointer;
}

.cell-title--link:hover {
  color: var(--wb-primary);
}

.cell-sub {
  font-size: 11.5px;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.detail-badge {
  display: inline-block;
  margin-top: 3px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 18px;
  width: fit-content;
}

.detail-badge--done {
  background: var(--wb-success-bg, #e8f5ec);
  color: var(--wb-success, #1f7a3d);
}

.detail-badge--pending {
  background: var(--wb-warning-bg, #faeeda);
  color: var(--wb-warning, #854f0b);
}

.detail-badge--failed {
  background: var(--wb-danger-bg, #fcebeb);
  color: var(--wb-danger, #a32d2d);
}

.wb-link {
  font-size: 12px;
  color: var(--wb-primary);
}
</style>
