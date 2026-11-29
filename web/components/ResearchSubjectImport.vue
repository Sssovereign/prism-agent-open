<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type { ResearchSubject } from '../../contracts/research';
import { v1 } from '../api';

const props = defineProps<{projectId:string;grantId:string}>();
const emit = defineEmits<{(event:'import',subject:ResearchSubject):void}>();
type Grant = {id:string;displayName:string;revoked:boolean};
type Directory = {path:string;entries:Array<{name:string;type:'file'|'directory'}>};
const expanded = ref(false), busy = ref(false), error = ref('');
const grants = ref<Grant[]>([]), selected = ref(''), directory = ref<Directory|null>(null);
const base = computed(() => `/api/v1/projects/${encodeURIComponent(props.projectId)}`);
let controller: AbortController | undefined;

function close() {
  controller?.abort();
  expanded.value = false;
  busy.value = false;
}
onBeforeUnmount(close);

async function request<T>(load:(signal:AbortSignal)=>Promise<T>, apply:(result:T)=>void) {
  controller?.abort();
  const attempt = controller = new AbortController();
  busy.value = true;
  error.value = '';
  try {
    const result = await load(attempt.signal);
    if (!attempt.signal.aborted) apply(result);
  } catch (cause) {
    if (!attempt.signal.aborted) error.value = cause instanceof Error ? cause.message : '读取失败，请重试';
  } finally {
    if (controller === attempt) busy.value = false;
  }
}

const list = (grantId:string, path:string, signal:AbortSignal) => v1<Directory>(`${base.value}/files?${new URLSearchParams({grantId,relativePath:path})}`,{signal});
function open() {
  if (expanded.value) { close(); return; }
  expanded.value = true;
  directory.value = null;
  grants.value = [];
  void request(async signal => {
    const available = (await v1<Grant[]>(`${base.value}/grants`,{signal})).filter(grant => !grant.revoked);
    const initial = available.find(grant => grant.id===props.grantId) ?? available[0];
    if (!initial) throw new Error('项目没有可用的文件夹授权');
    return {available,grant:initial.id,entries:await list(initial.id,'.',signal)};
  }, result => {
    grants.value = result.available;
    selected.value = result.grant;
    directory.value = result.entries;
  });
}

function navigate(grantId:string, path:string) {
  return request(signal => list(grantId,path,signal), result => {
    selected.value = grantId;
    directory.value = result;
  });
}
async function selectGrant(event:Event) {
  const control = event.target as HTMLSelectElement;
  await navigate(control.value,'.');
  control.value = selected.value;
}
function choose(name:string, type:'file'|'directory') {
  const path = [directory.value?.path,name].filter(Boolean).join('/');
  if (type === 'directory') { navigate(selected.value,path); return; }
  const body = JSON.stringify({grantId:selected.value,relativePath:path});
  void request(signal => v1<ResearchSubject>(`${base.value}/research/subject-file`,{method:'POST',body,signal}), subject => {
    emit('import',subject);
    close();
  });
}
</script>

<template>
  <button type="button" class="import-trigger" :aria-expanded="expanded" @click="open">从项目文件导入</button>
  <div v-if="expanded" class="subject-picker" aria-label="选择被评对象文件" :aria-busy="busy">
    <div class="picker-bar">
      <label v-if="grants.length > 1" class="picker-grant">
        <span>目录</span>
        <select :value="selected" :disabled="busy" @change="selectGrant">
          <option v-for="grant in grants" :key="grant.id" :value="grant.id">{{grant.displayName}}</option>
        </select>
      </label>
      <div v-if="directory" class="subject-path">
        <button v-if="directory.path" type="button" class="picker-nav-btn" :disabled="busy" @click="navigate(selected,directory.path.split('/').slice(0,-1).join('/')||'.')">← 上一级</button>
        <span class="path-crumb">{{directory.path || '根目录'}}</span>
      </div>
      <button type="button" class="picker-close" aria-label="关闭文件选择" @click="close">×</button>
    </div>
    <p v-if="busy" class="picker-status" role="status">正在读取项目文件…</p>
    <p v-if="error" class="picker-error" role="alert">{{error}}</p>
    <ul v-if="directory?.entries.length" class="picker-list">
      <li v-for="entry in directory.entries" :key="entry.name">
        <button type="button" class="picker-entry" :data-kind="entry.type" :disabled="busy" @click="choose(entry.name,entry.type)">
          <span class="entry-tag">{{entry.type==='directory'?'目录':'文件'}}</span>
          <span class="entry-name">{{entry.name}}{{entry.type==='directory'?'/':''}}</span>
        </button>
      </li>
    </ul>
    <p v-else-if="directory" class="picker-status">此目录没有可选文件</p>
  </div>
</template>

<style scoped>
.import-trigger{display:inline-flex;align-items:center;padding:3px 9px;border:1px solid var(--border);border-radius:999px;background:var(--bg-input);color:var(--fg-subtle);font-size:var(--text-ui-xs);line-height:1.4;cursor:pointer;transition:border-color .15s,background-color .15s,color .15s}
.import-trigger:hover,.import-trigger[aria-expanded="true"]{border-color:var(--border-hover);background:var(--hover);color:var(--fg)}
.subject-picker{grid-column:1/-1;display:flex;flex-direction:column;gap:6px;margin-top:4px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-input)}
.picker-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding-bottom:6px;border-bottom:.5px solid color-mix(in srgb,var(--border) 70%,transparent)}
.picker-grant{display:inline-flex;align-items:center;gap:6px;font-size:var(--text-ui-xs);color:var(--fg-subtle)}
.picker-grant select{border:1px solid var(--border);border-radius:6px;background:var(--bg-card);color:var(--fg);padding:2px 6px;font-size:var(--text-ui-xs)}
.subject-path{display:flex;align-items:center;gap:6px;min-width:0;flex:1}
.picker-nav-btn{border:0;padding:2px 6px;border-radius:6px;background:color-mix(in srgb,var(--fg) 6%,transparent);color:var(--fg-subtle);font-size:var(--text-ui-xs);cursor:pointer;flex:none}
.picker-nav-btn:hover:not(:disabled){background:var(--hover);color:var(--fg)}
.path-crumb{font-size:var(--text-ui-xs);color:var(--fg-subtlest);overflow-wrap:anywhere}
.picker-close{margin-left:auto;border:0;width:20px;height:20px;border-radius:999px;background:transparent;color:var(--fg-subtlest);cursor:pointer;font-size:14px;line-height:1;flex:none}
.picker-close:hover{background:var(--hover);color:var(--fg)}
.picker-list{list-style:none;margin:0;padding:0;max-height:180px;overflow:auto;display:flex;flex-direction:column;gap:2px}
.picker-entry{display:flex;align-items:center;gap:8px;width:100%;border:0;border-radius:6px;padding:5px 8px;background:transparent;color:var(--fg);font-size:var(--text-ui-xs);text-align:left;cursor:pointer;transition:background-color .12s}
.picker-entry:hover:not(:disabled){background:var(--hover)}
.entry-tag{flex:none;padding:1px 5px;border-radius:4px;background:color-mix(in srgb,var(--fg) 7%,transparent);color:var(--fg-subtlest);font-size:10px}
.picker-entry[data-kind="directory"] .entry-tag{background:color-mix(in srgb,var(--color-icon-blue,#508de0) 13%,transparent);color:var(--color-icon-blue,#508de0)}
.entry-name{min-width:0;overflow-wrap:anywhere}
.picker-status{margin:0;font-size:var(--text-ui-xs);color:var(--fg-subtlest)}
.picker-error{margin:0;font-size:var(--text-ui-xs);color:var(--danger)}
</style>
