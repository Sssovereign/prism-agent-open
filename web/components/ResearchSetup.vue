<script setup lang="ts">
import UiSelect from './UiSelect.vue';
import ModeIcon from './ModeIcon.vue';
import UiIcon from './UiIcon.vue';
import ResearchSubjectImport from './ResearchSubjectImport.vue';
import {computed,onMounted,ref,watch} from 'vue';
import type {ModelConfigView} from '../../contracts/models';
import { toast } from '../ui/toast';
import { v1 } from '../api';
import {DECISION_CANDIDATES_MAX,DECISION_CANDIDATES_MIN,JURY_CRITERIA_MAX,JURY_CRITERIA_TEMPLATES,appendCriteriaTemplate,normalizeDecision,type ResearchCriterionDraft,type ResearchDecisionDraft} from '../view-model/research';
import {t} from '../ui/i18n/index';
export interface ResearchSubjectDraft { title:string;content:string }
const props=defineProps<{mode:'debate'|'jury';configs:ModelConfigView[];models:Record<string,string>;binding:string;rounds:number;sourceText:string;decision:ResearchDecisionDraft|null;subject:ResearchSubjectDraft|null;criteria:ResearchCriterionDraft[];mcpToolIds:string[];projectId?:string;grantId?:string;objective?:string;reviewObjective?:string|null;revealToken?:number}>();
const emit=defineEmits<{(e:'update:models',value:Record<string,string>):void;(e:'update:rounds',value:number):void;(e:'update:sourceText',value:string):void;(e:'update:decision',value:ResearchDecisionDraft|null):void;(e:'update:subject',value:ResearchSubjectDraft|null):void;(e:'update:criteria',value:ResearchCriterionDraft[]):void;(e:'update:mcpToolIds',value:string[]):void;(e:'restore-objective'):void;(e:'cancel-review'):void}>();
const roleLabel=(role:string)=>t(`research.role.${role}`);
const actors=computed(()=>props.mode==='debate'?['pro','con','host']:['juror1','juror2','juror3','aggregate']);
const options=computed(()=>props.configs.filter(c=>c.enabled).flatMap(c=>c.models.filter(m=>m.enabled).map(m=>({value:`${c.id}:${m.modelId}`,label:`${c.name} · ${m.displayName}`}))));
function change(actor:string,value:string){emit('update:models',{...props.models,[actor]:value});}
// —— v2差异化表单：辩论「需要做决定」（候选2—6，含维持现状快捷项）；评审「被评对象+标准」（标准1—12，必达标记）——
// 与后端 freezeProtocolConfig 的边界一致；ID由服务端创建时冻结分配，前端只收集文本与必达标记。
const templateLabels={proposal:'技术 / 产品方案',research:'研报 / 基本面结论',delivery:'交付物 / 改动验收'};
const decisionOn=computed(()=>props.mode==='debate'&&props.decision!==null);
function toggleDecision(on:boolean){
  emit('update:decision',on?{proposition:'',candidates:[{text:''},{text:'维持现状'}]}:null);
}
function patchDecision(patch:Partial<ResearchDecisionDraft>){
  if(!props.decision)return;
  emit('update:decision',{...props.decision,...patch});
}
function patchCandidate(index:number,text:string){
  if(!props.decision)return;
  const candidates=props.decision.candidates.map((c,i)=>i===index?{text}:c);
  emit('update:decision',{...props.decision,candidates});
}
function addCandidate(text=''){
  if(!props.decision)return;
  if(props.decision.candidates.length>=DECISION_CANDIDATES_MAX){toast(`候选方案最多${DECISION_CANDIDATES_MAX}项`,{variant:'warning'});return;}
  emit('update:decision',{...props.decision,candidates:[...props.decision.candidates,{text}]});
}
function removeCandidate(index:number){
  if(!props.decision)return;
  if(props.decision.candidates.length<=DECISION_CANDIDATES_MIN){toast(`决策模式至少保留${DECISION_CANDIDATES_MIN}项候选`,{variant:'warning'});return;}
  emit('update:decision',{...props.decision,candidates:props.decision.candidates.filter((_,i)=>i!==index)});
}
function quickAddStatusQuo(){
  if(!props.decision)return;
  if(props.decision.candidates.some(c=>c.text.trim()==='维持现状'))return;
  addCandidate('维持现状');
}
// —— 能力扩展（设置归还自由度）：MCP=只读声明工具显式勾选。技能不再单独挑选——研究参与者
// 与普通任务共用同一份已启用技能装配（服务端 collectEnabledSkillPaths）。
// 候选清单在挂载时拉取；设置关闭或清单为空则整块不渲染（服务端仍会校验，UI只是不引导）。
const mcpCandidates=ref<Array<{qualifiedName:string;serverName:string;toolName:string;description:string}>>([]);
onMounted(async()=>{
  if(!props.projectId)return;
  try{
    const settings=await v1<{researchMcpTools?:boolean}>('/api/v1/agent-settings');
    if(settings.researchMcpTools!==false){
      const candidates=await v1<{tools:Array<{qualifiedName:string;serverName:string;toolName:string;description:string}>}>('/api/v1/research/mcp-candidates');
      mcpCandidates.value=candidates.tools;
    }
  }catch{ /* 候选拉取失败不阻塞研究设置；提交时服务端仍会校验 */ }
});
function toggleMcpTool(qualifiedName:string){
  emit('update:mcpToolIds',props.mcpToolIds.includes(qualifiedName)?props.mcpToolIds.filter(id=>id!==qualifiedName):[...props.mcpToolIds,qualifiedName]);
}
// 折叠摘要与提交共用 normalizeDecision 单一事实源：命题回退议题、候选剔空、与后端校验同口径
const decisionNormalized=computed(()=>normalizeDecision(props.decision,props.objective??''));
const candidateReady=computed(()=>decisionNormalized.value.ready);
function patchSubject(patch:Partial<ResearchSubjectDraft>){
  emit('update:subject',{title:props.subject?.title??'',content:props.subject?.content??'',...patch});
}
function importSubject(subject:ResearchSubjectDraft){
  patchSubject({title:props.subject?.title.trim()?props.subject.title:subject.title,content:subject.content});
}
function applyTemplate(template:ReadonlyArray<ResearchCriterionDraft>){
  const result=appendCriteriaTemplate(props.criteria,template);
  if(result.overflow)toast(`剩余 ${result.remaining} 条额度，评审标准最多 ${JURY_CRITERIA_MAX} 条`,{variant:'warning'});
  emit('update:criteria',result.criteria);
}
function patchCriterion(index:number,patch:Partial<ResearchCriterionDraft>){
  emit('update:criteria',props.criteria.map((c,i)=>i===index?{...c,...patch}:c));
}
function addCriterion(){
  if(props.criteria.length>=JURY_CRITERIA_MAX){toast(`评审标准最多${JURY_CRITERIA_MAX}项`,{variant:'warning'});return;}
  emit('update:criteria',[...props.criteria,{text:'',mustHave:false}]);
}
function removeCriterion(index:number){
  if(props.criteria.length<=1){toast('至少保留一项评审标准',{variant:'warning'});return;}
  emit('update:criteria',props.criteria.filter((_,i)=>i!==index));
}
const criteriaFilledCount=computed(()=>props.criteria.filter(c=>c.text.trim()).length);
const criteriaMustHaveCount=computed(()=>props.criteria.filter(c=>c.text.trim()&&c.mustHave).length);
const criteriaReady=computed(()=>criteriaFilledCount.value>0);
const subjectReady=computed(()=>!!props.subject&&props.subject.title.trim().length>0&&props.subject.content.trim().length>0);
const modeTitle=computed(()=>props.mode==='debate'?'辩论分析配置':'独立评审配置');
const modeSubtitle=computed(()=>props.mode==='debate'?'正反多轮质询 · 综合取舍建议':'背靠背按标准核查 · 程序计票裁决');
function candidateBadge(index:number){return String.fromCharCode(65+index);}
// 默认展开，让模型/资料区一目了然；用户折叠/展开后记住选择（prism- 前缀 localStorage 惯例）。
const OPEN_KEY='prism-research-setup-open';
const open=ref((()=>{try{return localStorage.getItem(OPEN_KEY)!=='0';}catch{return true;}})());
watch(open,v=>{try{localStorage.setItem(OPEN_KEY,v?'1':'0');}catch{}});
// 复核或提交校验失败时强制展开，避免折叠状态下看不到评审标准。
watch(()=>props.revealToken,(value,previous)=>{if(value&&value!==previous)open.value=true;});
onMounted(()=>{if(props.reviewObjective)open.value=true;});
const objectiveChanged=computed(()=>!!props.reviewObjective&&(props.objective??'').trim()!==props.reviewObjective.trim());
const summary=computed(()=>{
  const overridden=actors.value.filter(a=>props.models[a]).length;
  const bits=[overridden?`角色模型自定义 ${overridden} 项`:'角色跟随任务模型'];
  if(props.mode==='debate'){bits.push(`${props.rounds}轮交锋`);if(decisionOn.value)bits.push(candidateReady.value?'需做决定 · 候选已填':'需做决定 · 候选未填');}
  if(props.mode==='jury'){if(subjectReady.value)bits.push('已填被评对象');if(criteriaReady.value)bits.push(`评审标准 ${props.criteria.filter(c=>c.text.trim()).length} 项`);}
  if(props.sourceText.trim())bits.push(props.mode==='jury'?'已附参考依据资料':'已附共同资料');
  if(props.mcpToolIds.length)bits.push(`MCP 工具 ${props.mcpToolIds.length} 个`);
  return bits.join(' · ');
});
</script>
<template>
<section class="research-setup" :data-mode="mode" data-testid="research-setup">
  <button type="button" class="setup-head" :aria-expanded="open" @click="open=!open">
    <span class="setup-mode-badge"><ModeIcon :mode="mode" class="setup-mode-icon" /></span>
    <span class="setup-head-copy">
      <span class="setup-title-row">
        <span class="setup-title">{{modeTitle}}</span>
        <span class="tag-mock">试验版</span>
      </span>
      <span v-if="open" class="setup-subtitle">{{modeSubtitle}}</span>
    </span>
    <span v-if="!open" class="setup-summary">{{summary}}</span>
    <UiIcon name="chevron-down" :size="14" class="setup-chevron" :class="{open}" />
  </button>
  <div v-if="mode==='jury'&&reviewObjective" class="review-banner" :data-state="objectiveChanged?'changed':'ok'" data-testid="review-banner">
    <span class="review-banner-text">正在复核：{{reviewObjective.slice(0,80)}}{{reviewObjective.length>80?'…':''}}</span>
    <span class="review-banner-note">{{objectiveChanged?'议题已改动，复核须与原研究议题一致':'议题须与原研究保持一致'}}</span>
    <button v-if="objectiveChanged" type="button" class="text-btn" @click="emit('restore-objective')">恢复原议题</button>
    <button type="button" class="text-btn" @click="emit('cancel-review')">取消复核</button>
  </div>
  <Transition name="setup-expand" @before-enter="el=>el.removeAttribute('inert')" @before-leave="el=>el.setAttribute('inert','')">
  <div v-if="open" class="setup-body-wrap">
  <div class="setup-body-clip">
  <div class="setup-body">
    <!-- v2评审：两步核心卡片（①被评对象 ②评审标准），独立初判不受既往结论锚定 -->
    <div v-if="mode==='jury'" class="research-jury" data-testid="research-jury">
      <div class="jury-card jury-subject">
        <div class="card-section-head">
          <span class="step-pill">1</span>
          <span class="card-section-title">被评对象</span>
          <span class="card-section-hint">待核查的方案、稿件或结论</span>
        </div>
        <label class="decision-field">
          <span>标题</span>
          <input type="text" :value="subject?.title||''" maxlength="200" placeholder="如：方案 A 架构评审稿" @input="patchSubject({title:($event.target as HTMLInputElement).value})" />
        </label>
        <div class="decision-field">
          <div class="source-head subject-source-head">
            <label for="research-subject-content">材料正文（1–20000 字符，发起时冻结）</label>
            <ResearchSubjectImport v-if="projectId&&grantId" :key="projectId" :project-id="projectId" :grant-id="grantId" @import="importSubject" />
          </div>
          <textarea id="research-subject-content" :value="subject?.content||''" maxlength="20000" placeholder="粘贴待评审的方案、稿件或结论原文，或从项目文件导入。" @input="patchSubject({content:($event.target as HTMLTextAreaElement).value})" />
        </div>
      </div>
      <div class="jury-card jury-criteria">
        <div class="card-section-head">
          <span class="step-pill">2</span>
          <span class="card-section-title">评审标准</span>
          <span class="criteria-counter">{{criteriaFilledCount}}/{{JURY_CRITERIA_MAX}} 项 · 必达 {{criteriaMustHaveCount}}</span>
        </div>
        <div class="template-bar" role="group" aria-label="评审标准模板">
          <span class="template-bar-label">快速套用</span>
          <button v-for="template in JURY_CRITERIA_TEMPLATES" :key="template.id" type="button" class="template-chip" @click="applyTemplate(template.criteria)">+ {{templateLabels[template.id]}}</button>
        </div>
        <p v-if="reviewObjective" class="setup-callout">已根据原研究报告预填评审标准草稿，可按需增删或调整「必达」。</p>
        <div class="criteria-list">
          <div v-for="(criterion,index) in criteria" :key="index" class="criterion-row">
            <label class="criterion-must" :data-active="criterion.mustHave">
              <input type="checkbox" :checked="criterion.mustHave" @change="patchCriterion(index,{mustHave:($event.target as HTMLInputElement).checked})" />
              <span>必达</span>
            </label>
            <input type="text" :value="criterion.text" maxlength="2000" :aria-label="`评审标准${index+1}`" placeholder="如：核心假设有可核查的原始数据支撑" @input="patchCriterion(index,{text:($event.target as HTMLInputElement).value})" />
            <button v-if="criteria.length>1" type="button" class="row-remove" :aria-label="`移除评审标准${index+1}`" @click="removeCriterion(index)">×</button>
          </div>
        </div>
        <div class="candidate-actions">
          <button type="button" class="add-row-btn" @click="addCriterion()">+ 添加标准</button>
          <span class="inline-hint">全部必达标准判「满足」才可投通过；票数由程序计算</span>
        </div>
      </div>
    </div>
    <!-- v2辩论：决策配置卡片（可选命题 + 候选 2–6 项） -->
    <div v-if="mode==='debate'" class="research-decision" :data-active="decisionOn" data-testid="research-decision">
      <label class="decision-toggle">
        <input type="checkbox" :checked="decisionOn" @change="toggleDecision(($event.target as HTMLInputElement).checked)" />
        <span class="decision-toggle-copy">
          <span class="decision-toggle-title">本议题需要做出决定</span>
          <span class="decision-toggle-sub">开启后主持将交付「采用 / 试验 / 暂缓」与决定性主张</span>
        </span>
      </label>
      <template v-if="decisionOn&&decision">
        <div class="decision-body">
          <label class="decision-field">
            <span>决定命题</span>
            <input type="text" :value="decision.proposition" maxlength="2000" placeholder="留空则沿用下方输入的议题作为决定命题" @input="patchDecision({proposition:($event.target as HTMLInputElement).value})" />
          </label>
          <p v-if="decisionNormalized.propositionFromObjective&&decisionNormalized.proposition" class="setup-note">未填命题时将使用议题「{{decisionNormalized.proposition.slice(0,60)}}{{decisionNormalized.proposition.length>60?'…':''}}」。</p>
          <div class="decision-candidates">
            <div class="source-head">
              <span class="decision-label">候选方案（{{DECISION_CANDIDATES_MIN}}–{{DECISION_CANDIDATES_MAX}} 项，发起后冻结）</span>
            </div>
            <div v-for="(candidate,index) in decision.candidates" :key="index" class="candidate-row">
              <span class="candidate-badge">{{candidateBadge(index)}}</span>
              <input type="text" :value="candidate.text" maxlength="500" :aria-label="`候选方案${index+1}`" placeholder="输入候选方案名称或简要描述" @input="patchCandidate(index,($event.target as HTMLInputElement).value)" />
              <button v-if="decision.candidates.length>DECISION_CANDIDATES_MIN" type="button" class="row-remove" :aria-label="`移除候选方案${index+1}`" @click="removeCandidate(index)">×</button>
            </div>
            <div class="candidate-actions">
              <button type="button" class="add-row-btn" @click="addCandidate()">+ 添加候选</button>
              <button v-if="!decision.candidates.some(c=>c.text.trim()==='维持现状')" type="button" class="template-chip" @click="quickAddStatusQuo()">+ 维持现状</button>
            </div>
            <p v-if="decisionNormalized.candidates.length>=3" class="setup-callout">3 项及以上候选时：正方负责论证最有力的提案，反方负责对所有候选做压力测试。</p>
          </div>
        </div>
      </template>
    </div>
    <div class="setup-secondary-block">
      <div class="secondary-head">
        <span class="secondary-title">参与角色与模型</span>
        <span class="secondary-hint">各角色独立上下文，未指定时跟随任务模型</span>
      </div>
      <div class="research-models">
        <label v-for="actor in actors" :key="actor">
          <span>{{roleLabel(actor)}}</span>
          <UiSelect :label="`${roleLabel(actor)}模型`" :model-value="models[actor]||''" @change="change(actor,$event)" :options="[{value:'',label:'跟随任务模型'},...options]" />
        </label>
        <label v-if="mode==='debate'">
          <span>交锋轮次</span>
          <UiSelect label="交锋轮次" :model-value="rounds" @change="emit('update:rounds',Number($event))" :options="[{value:1,label:'1 轮'},{value:2,label:'2 轮'},{value:3,label:'3 轮'}]" />
        </label>
      </div>
    </div>
    <!-- 能力扩展：MCP 只读工具（发起时勾选冻结）。设置关闭或无候选时不渲染 -->
    <div v-if="mcpCandidates.length" class="research-capabilities">
      <div class="cap-block" data-testid="research-mcp">
        <span class="decision-label">MCP 只读工具（可选，发起时勾选冻结）</span>
        <div class="cap-tools" role="group" aria-label="勾选 MCP 工具">
          <label v-for="tool in mcpCandidates" :key="tool.qualifiedName" class="cap-tool" :title="tool.description">
            <input type="checkbox" :checked="mcpToolIds.includes(tool.qualifiedName)" @change="toggleMcpTool(tool.qualifiedName)" />
            <span class="cap-tool-name">{{tool.serverName}} / {{tool.toolName}}</span>
          </label>
        </div>
      </div>
    </div>
    <div class="research-source">
      <div class="source-head">
        <span>{{mode==='jury'?'参考依据资料':'共同资料'}}（可选，最多 20000 字符/份）</span>
      </div>
      <!-- 研究复用普通Agent能力：项目文件由参与者以只读工具直接查看（list_dir/grep_files/read_file），
           显式图片附件经输入框附件入口上传（服务端创建时冻结并按角色核验视觉）；这里只收纯文本资料 -->
      <textarea :aria-label="mode==='jury'?'参考依据资料':'共同资料'" :value="sourceText" maxlength="20000" :placeholder="mode==='jury'?'粘贴用于核查被评对象的参考资料、数据或规范原文（非被评对象本身）。':'粘贴研究参考资料原文；项目文件可由参与者直接读取，图片请用输入框附件上传。'" @input="emit('update:sourceText',($event.target as HTMLTextAreaElement).value)" />
    </div>
    <p class="setup-note">网页读取可直接使用，关键词搜索需在设置中配置搜索服务；无引证的结论会标明证据不足。</p>
  </div>
  </div>
  </div>
  </Transition>
</section>
</template>
<style scoped>
/* 发起前研究设置卡：与输入框并成一个气泡——上圆下平，底边框兼作与输入区的分隔线；顶边圆角随输入框 squircle 约定。 */
.research-setup{width:var(--conversation-content-width);margin:0 auto;border:.5px solid var(--border);border-radius:16px 16px 0 0;background:var(--bg-input);overflow:hidden;transition:border-color .15s}
@supports (corner-shape: squircle){.research-setup{corner-shape:squircle;border-radius:32px 32px 0 0}}
.setup-head{display:flex;align-items:center;gap:10px;width:100%;min-height:48px;padding:10px 14px;border:0;background:none;color:var(--fg);text-align:left;cursor:pointer;transition:background-color .15s}
.setup-head:hover{background:color-mix(in srgb,var(--fg) 3%,transparent)}
.setup-mode-badge{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;border-radius:8px;background:color-mix(in srgb,var(--fg) 6%,transparent);color:var(--fg-subtle)}
.research-setup[data-mode="debate"] .setup-mode-badge{background:color-mix(in srgb,var(--color-icon-blue,#508de0) 14%,transparent);color:var(--color-icon-blue,#508de0)}
.research-setup[data-mode="jury"] .setup-mode-badge{background:color-mix(in srgb,var(--success,#22c55e) 14%,transparent);color:var(--success,#22c55e)}
.setup-mode-icon{flex:none}
.setup-head-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.setup-title-row{display:flex;align-items:center;gap:8px}
.setup-title{font-size:var(--text-ui-base);font-weight:600;letter-spacing:-.01em}
.setup-subtitle{font-size:var(--text-ui-xs);color:var(--fg-subtlest);line-height:1.4}
.setup-summary{margin-left:auto;color:var(--fg-subtlest);font-size:var(--text-ui-sm);max-width:52%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.setup-chevron{margin-left:auto;flex:none;color:var(--fg-subtlest);transition:transform .24s cubic-bezier(.2,.8,.2,1)}
.setup-summary+.setup-chevron{margin-left:8px}
.setup-chevron.open{transform:rotate(180deg)}
/* 用内容实际高度伸缩，支持窄屏换行与资料输入框拖高；离场期间禁用内部焦点。 */
.setup-body-wrap{display:grid;grid-template-rows:1fr;opacity:1;transition:grid-template-rows .24s cubic-bezier(.2,.8,.2,1),opacity .18s ease}
.setup-body-clip{min-height:0;overflow:hidden}
.setup-expand-enter-from,.setup-expand-leave-to{grid-template-rows:0fr;opacity:0}
.setup-body{display:flex;flex-direction:column;gap:12px;padding:4px 14px 14px;border-top:.5px solid color-mix(in srgb,var(--border) 65%,transparent)}
.setup-note{margin:0;color:var(--fg-subtlest);font-size:var(--text-ui-xs);line-height:1.6}
.setup-callout{margin:0;padding:7px 10px;border-radius:8px;background:color-mix(in srgb,var(--color-icon-blue,#508de0) 9%,transparent);border:1px solid color-mix(in srgb,var(--color-icon-blue,#508de0) 20%,transparent);color:var(--fg-subtle);font-size:var(--text-ui-xs);line-height:1.55}
.review-banner{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;padding:8px 14px;border-top:.5px solid var(--border);background:color-mix(in srgb,var(--color-icon-blue,#508de0) 6%,transparent);font-size:var(--text-ui-sm);color:var(--fg-subtle)}
.review-banner-text{color:var(--fg);font-weight:500;overflow-wrap:anywhere}
.review-banner-note{color:var(--fg-subtlest)}
.review-banner[data-state="changed"]{background:color-mix(in srgb,var(--warning,#f59e0b) 9%,transparent)}
.review-banner[data-state="changed"] .review-banner-note{color:var(--warning)}
/* 评审两步卡片 */
.research-jury{display:flex;flex-direction:column;gap:10px}
.jury-card{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid color-mix(in srgb,var(--border) 85%,transparent);border-radius:10px;background:var(--bg-card)}
.card-section-head{display:flex;align-items:center;gap:8px;min-width:0}
.step-pill{display:inline-flex;align-items:center;justify-content:center;flex:none;width:20px;height:20px;border-radius:999px;background:color-mix(in srgb,var(--success,#22c55e) 16%,transparent);color:var(--success,#22c55e);font-size:11px;font-weight:650}
.card-section-title{font-size:var(--text-ui-sm);font-weight:600;color:var(--fg)}
.card-section-hint{font-size:var(--text-ui-xs);color:var(--fg-subtlest)}
.criteria-counter{margin-left:auto;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--fg) 6%,transparent);color:var(--fg-subtle);font-size:11px;font-variant-numeric:tabular-nums}
.template-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.template-bar-label{font-size:var(--text-ui-xs);color:var(--fg-subtlest);margin-right:2px}
.template-chip{display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border:1px solid var(--border);border-radius:999px;background:var(--bg-input);color:var(--fg-subtle);font-size:var(--text-ui-xs);line-height:1.3;cursor:pointer;transition:border-color .15s,background-color .15s,color .15s}
.template-chip:hover{border-color:var(--border-hover);background:var(--hover);color:var(--fg)}
.criteria-list{display:flex;flex-direction:column;gap:7px}
/* 辩论决策卡片 */
.research-decision{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid color-mix(in srgb,var(--border) 85%,transparent);border-radius:10px;background:var(--bg-card);transition:border-color .15s}
.research-decision[data-active="true"]{border-color:color-mix(in srgb,var(--color-icon-blue,#508de0) 35%,var(--border))}
.decision-toggle{display:flex;align-items:flex-start;gap:9px;cursor:pointer}
.decision-toggle input{margin-top:3px;accent-color:var(--color-icon-blue,#508de0)}
.decision-toggle-copy{display:flex;flex-direction:column;gap:2px}
.decision-toggle-title{font-size:var(--text-ui-sm);font-weight:600;color:var(--fg)}
.decision-toggle-sub{font-size:var(--text-ui-xs);color:var(--fg-subtlest)}
.decision-body{display:flex;flex-direction:column;gap:10px;padding-top:8px;border-top:.5px solid color-mix(in srgb,var(--border) 70%,transparent)}
.decision-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.decision-field>span{font-size:var(--text-ui-xs);color:var(--fg-subtle);font-weight:500}
.decision-field input[type="text"],.decision-field textarea{width:100%;min-width:0;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--fg);padding:8px 10px;font-size:var(--text-ui-sm);line-height:1.5;transition:border-color .15s,box-shadow .15s}
.decision-field textarea{min-height:92px;resize:vertical}
.decision-field input:focus,.decision-field textarea:focus{outline:none;border-color:var(--border-hover);box-shadow:0 0 0 2px color-mix(in srgb,var(--color-icon-blue,#508de0) 14%,transparent)}
.decision-field input::placeholder,.decision-field textarea::placeholder{color:var(--fg-subtlest)}
.decision-candidates{display:flex;flex-direction:column;gap:7px}
.decision-label{font-size:var(--text-ui-xs);color:var(--fg-subtle);font-weight:500}
.candidate-row,.criterion-row{display:flex;align-items:center;gap:7px;min-width:0}
.candidate-badge{display:inline-flex;align-items:center;justify-content:center;flex:none;width:22px;height:22px;border-radius:6px;background:color-mix(in srgb,var(--fg) 7%,transparent);color:var(--fg-subtle);font-size:11px;font-weight:600}
.candidate-row input[type="text"],.criterion-row input[type="text"]{flex:1;min-width:0;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--fg);padding:7px 10px;font-size:var(--text-ui-sm);line-height:1.45;transition:border-color .15s,box-shadow .15s}
.candidate-row input:focus,.criterion-row input:focus{outline:none;border-color:var(--border-hover);box-shadow:0 0 0 2px color-mix(in srgb,var(--color-icon-blue,#508de0) 14%,transparent)}
.candidate-row input::placeholder,.criterion-row input::placeholder{color:var(--fg-subtlest)}
.criterion-must{display:inline-flex;align-items:center;gap:4px;flex:none;padding:4px 8px;border:1px solid var(--border);border-radius:999px;background:var(--bg-input);font-size:11px;color:var(--fg-subtlest);cursor:pointer;user-select:none;transition:border-color .15s,background-color .15s,color .15s}
.criterion-must[data-active="true"]{border-color:color-mix(in srgb,var(--color-icon-blue,#508de0) 45%,transparent);background:color-mix(in srgb,var(--color-icon-blue,#508de0) 13%,transparent);color:var(--color-icon-blue,#508de0);font-weight:500}
.criterion-must input{width:12px;height:12px;margin:0;accent-color:var(--color-icon-blue,#508de0)}
.row-remove{display:inline-flex;align-items:center;justify-content:center;flex:none;width:22px;height:22px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--fg-subtlest);cursor:pointer;font-size:14px;line-height:1;transition:background-color .12s,color .12s}
.row-remove:hover{background:var(--hover);color:var(--fg)}
.candidate-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:2px}
.add-row-btn{display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border:1px dashed var(--border);border-radius:8px;background:transparent;color:var(--fg-subtle);font-size:var(--text-ui-xs);cursor:pointer;transition:border-color .15s,background-color .15s,color .15s}
.add-row-btn:hover{border-color:var(--border-hover);background:var(--hover);color:var(--fg)}
.inline-hint{font-size:var(--text-ui-xs);color:var(--fg-subtlest);margin-left:auto}
/* 次级配置区（角色模型、MCP、参考资料） */
.setup-secondary-block{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--border) 65%,transparent);border-radius:10px;background:color-mix(in srgb,var(--bg-card) 60%,transparent)}
.secondary-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
.secondary-title{font-size:var(--text-ui-xs);font-weight:600;color:var(--fg-subtle)}
.secondary-hint{font-size:11px;color:var(--fg-subtlest)}
.research-models{display:grid;grid-template-columns:repeat(auto-fit,minmax(144px,1fr));gap:8px}
.research-models label{display:flex;flex-direction:column;gap:4px;min-width:0}
.research-models label>span{font-size:var(--text-ui-xs);color:var(--fg-subtlest)}
.research-capabilities{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--border) 65%,transparent);border-radius:10px;background:color-mix(in srgb,var(--bg-card) 60%,transparent)}
.cap-block{display:flex;flex-direction:column;gap:6px}
.cap-tools{display:flex;flex-direction:column;gap:4px}
.cap-tool{display:flex;align-items:center;gap:8px;font-size:var(--text-ui-sm);color:var(--fg);min-width:0;cursor:pointer}
.cap-tool input{accent-color:var(--color-icon-blue,#508de0);flex:none}
.cap-tool-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.research-source{display:flex;flex-direction:column;gap:6px}
.source-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.source-head>span{font-size:var(--text-ui-xs);color:var(--fg-subtle);font-weight:500}
.subject-source-head{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center}
.subject-source-head>label{font-size:var(--text-ui-xs);color:var(--fg-subtle);font-weight:500}
.research-source textarea{width:100%;min-width:0;min-height:60px;resize:vertical;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--fg);padding:8px 10px;font-size:var(--text-ui-sm);line-height:1.5;transition:border-color .15s,box-shadow .15s}
.research-source textarea::placeholder{color:var(--fg-subtlest)}
.research-source textarea:focus{outline:none;border-color:var(--border-hover);box-shadow:0 0 0 2px color-mix(in srgb,var(--color-icon-blue,#508de0) 14%,transparent)}
:global([data-reduce-motion=true]) .setup-body-wrap,:global([data-reduce-motion=true]) .setup-chevron{transition:none}
@media(prefers-reduced-motion:reduce){.setup-body-wrap,.setup-chevron{transition:none}}
</style>
