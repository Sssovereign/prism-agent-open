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
  <button type="button" class="text-btn" :aria-expanded="expanded" @click="open">从项目文件导入</button>
  <div v-if="expanded" class="subject-picker" aria-label="选择被评对象文件" :aria-busy="busy">
    <label v-if="grants.length > 1">
      授权文件夹
      <select :value="selected" :disabled="busy" @change="selectGrant">
        <option v-for="grant in grants" :key="grant.id" :value="grant.id">{{grant.displayName}}</option>
      </select>
    </label>
    <div v-if="directory" class="subject-path">
      <button v-if="directory.path" type="button" class="text-btn" :disabled="busy" @click="navigate(selected,directory.path.split('/').slice(0,-1).join('/')||'.')">上一级</button>
      <span>{{directory.path || '根目录'}}</span>
    </div>
    <p v-if="busy" role="status">正在读取项目文件…</p>
    <p v-if="error" role="alert">{{error}}</p>
    <ul v-if="directory?.entries.length">
      <li v-for="entry in directory.entries" :key="entry.name">
        <button type="button" class="text-btn" :disabled="busy" @click="choose(entry.name,entry.type)">{{entry.name}}{{entry.type==='directory'?'/':''}}</button>
      </li>
    </ul>
    <p v-else-if="directory">此目录没有可选文件</p>
  </div>
</template>

<style scoped>
.subject-picker{grid-column:1/-1;display:grid;gap:6px;padding:8px 10px;border:1px solid var(--border-subtle);border-radius:8px}
.subject-picker ul{list-style:none;margin:0;padding:0;max-height:180px;overflow:auto}
.subject-picker button{max-width:100%;text-align:left;overflow-wrap:anywhere;white-space:normal}
.subject-picker p{margin:0}
.subject-picker [role="alert"]{color:var(--danger)}
.subject-path{display:flex;gap:8px;min-width:0;overflow-wrap:anywhere}
</style>
