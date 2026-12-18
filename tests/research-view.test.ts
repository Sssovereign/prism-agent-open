import {test} from 'node:test';
import assert from 'node:assert/strict';
import {researchProgress,researchAnchorTop,canRequestEarlySummary,phaseNavLabel,railGroupKey,phaseAtScroll,claimTargetIndex,speechSummary,majorityVerdict,inputViewOf,dispositionFields,reviewSubjectFor,normalizeDecision,juryDraftIssue,effectiveJuryObjective,reviewCriteriaFor,JURY_CRITERIA_TEMPLATES,appendCriteriaTemplate,jurySubjectFromReply,linkRecordRefs} from '../web/view-model/research.js';
import type {ResearchRecord,ResearchReport,ResearchView} from '../contracts/research.js';

const record=(over:Partial<ResearchRecord>):ResearchRecord=>({id:'r',kind:'source',participantId:null,phaseTaskId:null,title:'资料',content:'',hash:'h',url:null,truncated:false,published:true,...over});
const view=(over:Partial<ResearchView>):ResearchView=>({id:'v',phaseTaskId:'pt1',participantId:'p1',role:'pro',recordIds:['r'],hashes:{r:'h'},tools:['research_read','research_search'],supplementThrough:0,policyVersion:'research-v1',...over});
const report=(over:Partial<ResearchReport>={}):ResearchReport=>({version:2,runId:'run',mode:'debate',text:'结论',execution:'complete',evidenceStatus:'insufficient',sourceCount:0,evidenceCount:0,claimCount:0,tally:null,limitations:[],recordIds:[],...over});

test('研究进度只计提交完的初判，汇总不计为第四票；导航按实际粘滞高度定位',()=>{
 const phases=[{role:'juror',status:'succeeded'},{role:'juror',status:'running'},{role:'juror',status:'pending'},{role:'aggregate',status:'pending'}];
 assert.deepEqual(researchProgress('jury',phases),{current:phases[1],done:1,total:3,skipped:0});
 assert.deepEqual(researchProgress('debate',[{role:'pro',status:'succeeded'},{role:'con',status:'skipped'},{role:'host',status:'pending'}]),{current:null,done:1,total:2,skipped:1});
 assert.equal(researchAnchorTop(300,81,260,43),424);
 assert.equal(researchAnchorTop(0,81,90,43),0);
});

test('提前汇总入口只在运行中的辩论尚有未开始交锋时显示',()=>{
 const pending={role:'con',roundNo:1,status:'pending'};
 assert.equal(canRequestEarlySummary('debate','created',[pending]),true);
 assert.equal(canRequestEarlySummary('debate','running',[pending]),true);
 assert.equal(canRequestEarlySummary('jury','running',[pending]),false);
 assert.equal(canRequestEarlySummary('debate','waiting_input',[pending]),false);
 assert.equal(canRequestEarlySummary('debate','running',[]),false);
 for(const status of ['running','succeeded','skipped']){
  assert.equal(canRequestEarlySummary('debate','running',[{...pending,roundNo:0},{...pending,status},{role:'host',status:'pending'}]),false);
 }
});

test('评审议题优先人工输入，否则由标题生成并限制长度',()=>{
 assert.equal(effectiveJuryObjective(' 指定重点 ',{title:'方案 A'}),'指定重点');
 assert.equal(effectiveJuryObjective(' ',{title:' 方案 A '}),'评审：方案 A');
 assert.equal(effectiveJuryObjective('',null),'');
 assert.equal(effectiveJuryObjective('',{title:' '}),'');
 assert.equal(effectiveJuryObjective('',{title:'甲'.repeat(20_000)}).length,20_000);
});

test('复核标准从三种处置提取并去重，保留必达属性',()=>{
 assert.deepEqual(reviewCriteriaFor(report({disposition:{kind:'adopt',hardConstraints:' 保留数据；保持兼容\n保留数据'}})),[
  {text:'保留数据',mustHave:true},{text:'保持兼容',mustHave:true},
 ]);
 assert.deepEqual(reviewCriteriaFor(report({disposition:{kind:'trial',successCriteria:'吞吐达标;错误率达标',scope:'先试两个节点',reEvalTrigger:'覆盖两周'}})),[
  {text:'吞吐达标',mustHave:true},{text:'错误率达标',mustHave:true},{text:'先试两个节点',mustHave:false},{text:'覆盖两周',mustHave:false},
 ]);
 assert.deepEqual(reviewCriteriaFor(report({disposition:{kind:'defer',missingEvidence:'核对订单',reDecisionConditions:'确认回款'}})),[
  {text:'核对订单',mustHave:true},{text:'确认回款',mustHave:true},
 ]);
});

test('复核已有评审继承标准，旧报告用限制或默认项补足，长度与数量有上限',()=>{
 const old=[{id:'k1',text:' 核对原文 ',mustHave:true},{id:'k2',text:'核对日期',mustHave:false}];
 assert.deepEqual(reviewCriteriaFor(report({mode:'jury',criteria:old})),old.map(({text,mustHave})=>({text:text.trim(),mustHave})));
 assert.deepEqual(reviewCriteriaFor(report({limitations:['样本有限','费用口径待核','无需纳入']})),[
  {text:'核查限制项：样本有限',mustHave:false},{text:'核查限制项：费用口径待核',mustHave:false},
 ]);
 assert.equal(reviewCriteriaFor(report()).filter(item=>item.mustHave).length,2);
 const long=Array.from({length:15},(_,i)=>`${i} ${'甲'.repeat(2100)}`).join('\n');
 const result=reviewCriteriaFor(report({disposition:{kind:'adopt',hardConstraints:long}}));
 assert.equal(result.length,12);
 assert.ok(result.every(item=>item.text.length===2000));
});

test('评审标准模板合法，空白直接填入，超限保留全部自定义标准',()=>{
 for(const {criteria} of JURY_CRITERIA_TEMPLATES){
  assert.ok(criteria.length>=1&&criteria.length<=12&&criteria.every(item=>item.text.trim())&&criteria.some(item=>item.mustHave));
 }
 const template=JURY_CRITERIA_TEMPLATES[0].criteria;
 assert.deepEqual(appendCriteriaTemplate([{text:' ',mustHave:false}],template).criteria,template);
 const filled=Array.from({length:11},(_,i)=>({text:`自定义第 ${i+1} 条`,mustHave:i===0}));
 const appended=appendCriteriaTemplate(filled,template);
 assert.equal(appended.overflow,true);
 assert.equal(appended.remaining,1);
 assert.deepEqual(appended.criteria,[...filled,template[0]]);
 assert.equal(appendCriteriaTemplate(appended.criteria,template).criteria.length,12);
});

test('普通答复转评审保留正文和首行，长答复带可见提示所需的截取状态',()=>{
 assert.deepEqual(jurySubjectFromReply('\n方案 A\n正文'),{subject:{title:'方案 A',content:'\n方案 A\n正文'},truncated:false});
 const converted=jurySubjectFromReply('甲'.repeat(20_001));
 assert.equal(converted.subject.title.length,200);
 assert.equal(converted.subject.content.length,20_000);
 assert.equal(converted.truncated,true);
});

test('research面板: 阶段导航标签按phaseKey与轮次组织',()=>{
 assert.equal(phaseNavLabel({id:'p',label:'pro',role:'pro',ordinal:0,phaseKey:'opening_pro',roundNo:0,status:'succeeded'},{role:'正方',opening:'开题',round:(n)=>`第${n}轮`}),'正方 · 开题');
 assert.equal(phaseNavLabel({id:'p',label:'pro',role:'pro',ordinal:2,phaseKey:'round_2_pro',roundNo:2,status:'running'},{role:'正方',opening:'开题',round:(n)=>`第${n}轮`}),'正方 · 第2轮');
 assert.equal(phaseNavLabel({id:'p',label:'host',role:'host',ordinal:4,phaseKey:'host',roundNo:0,status:'pending'},{role:'主持',opening:'开题',round:(n)=>`第${n}轮`}),'主持');
});

test('research面板: 导航轨分组键开题成对、轮次按轮分档',()=>{
 assert.equal(railGroupKey({id:'p',label:'pro',role:'pro',ordinal:0,phaseKey:'opening_pro',roundNo:0,status:'succeeded'}),'opening');
 assert.equal(railGroupKey({id:'p',label:'con',role:'con',ordinal:1,phaseKey:'opening_con',roundNo:0,status:'succeeded'}),'opening');
 assert.equal(railGroupKey({id:'p',label:'pro',role:'pro',ordinal:2,phaseKey:'round_1_pro',roundNo:1,status:'running'}),'round:1');
 assert.equal(railGroupKey({id:'p',label:'pro',role:'pro',ordinal:4,phaseKey:'round_2_pro',roundNo:2,status:'pending'}),'round:2');
 assert.equal(railGroupKey({id:'p',label:'host',role:'host',ordinal:6,phaseKey:'host',roundNo:0,status:'pending'}),'host');
 assert.equal(railGroupKey({id:'p',label:'juror1',role:'juror',ordinal:0,status:'succeeded'}),'juror');
});

test('research面板: 滚动停留判定取锚线上最后一个阶段并触底兜底',()=>{
 const entries=[{id:'p1',top:0},{id:'p2',top:600},{id:'p3',top:1400}];
 assert.equal(phaseAtScroll([],96),'');
 assert.equal(phaseAtScroll(entries,-100),'');
 assert.equal(phaseAtScroll(entries,96),'p1');
 assert.equal(phaseAtScroll(entries,600),'p2');
 assert.equal(phaseAtScroll(entries,1350),'p2');
 assert.equal(phaseAtScroll(entries,1400),'p3');
 assert.equal(phaseAtScroll(entries,-100,true),'p3');
 assert.equal(phaseAtScroll(entries,96,true),'p3');
});

test('research面板: 回应定位索引覆盖本轮与继承的已发布主张',()=>{
 const records=[
  record({id:'s1',kind:'statement',phaseTaskId:'pt1',content:JSON.stringify({claims:[{id:'pt1:c1',text:'主张一'},{id:'pt1:c2',text:'主张二'}]})}),
  record({id:'s2',kind:'opinion',phaseTaskId:'ptX',content:JSON.stringify({claims:[{id:'ptX:c1'}]})}),
  record({id:'s3',kind:'statement',phaseTaskId:'pt1',content:'不是JSON'}),
  record({id:'s4',kind:'verdict',title:'旧陪审结论',content:JSON.stringify({claims:[{id:'old:c1',text:'旧主张'}]})}),
  record({id:'s5',kind:'opinion',published:false,content:JSON.stringify({claims:[{id:'sealed:c1',text:'封存主张'}]})}),
 ];
 const index=claimTargetIndex(records,id=>id==='pt1'?{label:'正方',roundNo:0}:null);
 assert.equal(index.size,3);
 assert.deepEqual(index.get('pt1:c1'),{phaseId:'pt1',roleLabel:'正方',roundNo:0,claimNo:1,text:'主张一'});
 assert.equal(index.has('ptX:c1'),false);
 assert.deepEqual(index.get('old:c1'),{phaseId:null,roleLabel:'旧陪审结论',roundNo:0,claimNo:1,text:'旧主张'});
 assert.equal(index.has('sealed:c1'),false);
});

test('research面板: 复核输入使用方案或主张原文，旧裁决留在来源报告',()=>{
 const report:ResearchReport={
  version:2,runId:'debate',mode:'debate',text:'旧主持裁决',summary:'旧裁决推荐方案 A',execution:'complete',
  evidenceStatus:'insufficient',sourceCount:0,evidenceCount:0,claimCount:0,tally:null,limitations:[],recordIds:[],
  decision:{required:true,proposition:'上线哪种方案？',candidates:[{id:'a',text:'先上线可读性'}]},
  disposition:{kind:'adopt',candidateId:'a'},
 };
 assert.deepEqual(reviewSubjectFor(report,'上线哪种方案？'),{title:'先上线可读性',content:'先上线可读性'});
 assert.equal(reviewSubjectFor(report,'上线哪种方案？','旧报告兼容是硬约束').content,'旧报告兼容是硬约束');
});

test('research面板: 无决策辩论复核以主持结论为被评对象，空结论回退议题',()=>{
 const report:ResearchReport={version:2,runId:'debate',mode:'debate',text:'完整主持结论',summary:'结论摘要',execution:'complete',evidenceStatus:'insufficient',sourceCount:0,evidenceCount:0,claimCount:0,tally:null,limitations:[],recordIds:[]};
 assert.deepEqual(reviewSubjectFor(report,'是否迁移？'),{title:'是否迁移？',content:'结论摘要\n\n完整主持结论'});
 assert.equal(reviewSubjectFor({...report,summary:'完整主持结论'},'是否迁移？').content,'完整主持结论');
 const empty:ResearchReport={version:2,runId:'debate',mode:'debate',text:'',execution:'complete',evidenceStatus:'insufficient',sourceCount:0,evidenceCount:0,claimCount:0,tally:null,limitations:[],recordIds:[]};
 assert.equal(reviewSubjectFor(empty,'是否迁移？').content,'是否迁移？');
});

test('评审草稿: 被评对象与至少一项标准缺一不可',()=>{
 assert.equal(juryDraftIssue(null,[{text:'a'}]),'subject');
 assert.equal(juryDraftIssue({title:'t',content:' '},[{text:'a'}]),'subject');
 assert.equal(juryDraftIssue({title:'t',content:'c'},[{text:'  '}]),'criteria');
 assert.equal(juryDraftIssue({title:'t',content:'c'},[{text:''},{text:'b'}]),null);
});

test('research面板: 发言摘要优先summary并按正文长度回退',()=>{
 assert.equal(speechSummary({summary:' 摘要 ',text:'正文'}),'摘要');
 assert.equal(speechSummary({text:'短正文'}),'短正文');
 const long='长'.repeat(150);
 assert.equal(speechSummary({text:long}),`${'长'.repeat(140)}…`);
 assert.equal(speechSummary(null),'');
});

test('research面板: 程序多数判定要求同一判定至少两票',()=>{
 assert.deepEqual(majorityVerdict({pro:1,con:2,mixed:0,insufficient:0,abstain:0}),{key:'con',count:2});
 assert.equal(majorityVerdict({pro:1,con:1,mixed:1,insufficient:0,abstain:0}),null);
 assert.deepEqual(majorityVerdict({pro:3,con:2}),{key:'pro',count:3});
 assert.equal(majorityVerdict(null),null);
 assert.equal(majorityVerdict({}),null);
});

test('research面板: 处置字段按类型分组展示',()=>{
 assert.deepEqual(dispositionFields('adopt'),['candidateId','hardConstraints']);
 assert.deepEqual(dispositionFields('trial'),['scope','successCriteria','reEvalTrigger']);
 assert.deepEqual(dispositionFields('defer'),['missingEvidence','howToObtain','reDecisionConditions']);
 assert.deepEqual(dispositionFields('unknown'),[]);
});

test('research面板: 输入视野按冻结视图分类并反映联网搜索状态',()=>{
 const records=[
  record({id:'r1',kind:'source',title:'共同资料',content:'x'}),
  record({id:'r2',kind:'statement',phaseTaskId:'pt1',title:'【pro】发言',content:'x'}),
  record({id:'r3',kind:'statement',phaseTaskId:'pt1',title:'未发布发言',content:'x',published:false}),
  record({id:'r4',kind:'supplement',title:'用户补充',content:'x'}),
  record({id:'r5',kind:'source',title:'视图外资料',content:'x'}),
 ];
 const summary=inputViewOf(view({recordIds:['r1','r2','r3','r4'],supplementThrough:2,tools:['research_read','research_search','web_search']}),records);
 assert.equal(summary.sourceCount,1);assert.equal(summary.speechCount,1);
 assert.equal(summary.supplementVersion,2);assert.equal(summary.webSearch,true);
 assert.deepEqual(summary.categories.map(c=>c.key),['sources','speeches','supplements']);
 assert.deepEqual(summary.categories[0]!.titles,['共同资料']);
 const offline=inputViewOf(view({recordIds:['r1'],tools:['research_read']}),records);
 assert.equal(offline.webSearch,false);
 assert.equal(offline.categories.length,1);
});

test('决定草稿归一化: 命题回退议题并剔空候选',()=>{
 const n=normalizeDecision({proposition:'  ',candidates:[{text:' 方案A '},{text:''},{text:'维持现状'}]},' 采用哪种方案？ ');
 assert.equal(n.proposition,'采用哪种方案？');
 assert.equal(n.propositionFromObjective,true);
 assert.deepEqual(n.candidates.map(c=>c.text),['方案A','维持现状']);
 assert.equal(n.ready,true);
 assert.deepEqual(n.issues,[]);
});

test('决定草稿归一化: 显式命题优先且候选不足不就绪',()=>{
 const n=normalizeDecision({proposition:' 自定义命题 ',candidates:[{text:'A'}]},'议题');
 assert.equal(n.proposition,'自定义命题');
 assert.equal(n.propositionFromObjective,false);
 assert.deepEqual(n.issues,['candidates-insufficient']);
 assert.equal(n.ready,false);
});

test('决定草稿归一化: 议题超长不静默截断，要求显式短命题',()=>{
 const long='长'.repeat(2001);
 const n=normalizeDecision({proposition:'',candidates:[{text:'A'},{text:'B'}]},long);
 assert.equal(n.proposition,'');
 assert.deepEqual(n.issues,['proposition-too-long']);
 assert.equal(n.ready,false);
 const fixed=normalizeDecision({proposition:'短命题',candidates:[{text:'A'},{text:'B'}]},long);
 assert.equal(fixed.ready,true);
});

test('决定草稿归一化: 超限候选与空草案分别报issue',()=>{
 const tooLong=normalizeDecision({proposition:'长'.repeat(2001),candidates:[{text:'A'},{text:'B'}]},'');
 assert.deepEqual(tooLong.issues,['proposition-too-long']);
 const many=normalizeDecision({proposition:'p',candidates:Array.from({length:7},(_,i)=>({text:`c${i}`}))},'');
 assert.deepEqual(many.issues,['candidates-too-many']);
 const longCand=normalizeDecision({proposition:'p',candidates:[{text:'a'.repeat(501)},{text:'B'}]},'');
 assert.deepEqual(longCand.issues,['candidate-too-long']);
 const empty=normalizeDecision(null,'  ');
 assert.equal(empty.issues.includes('proposition-empty'),true);
 assert.equal(empty.ready,false);
});

test('研究正文记录短ID转为可点击站内锚点并跳过代码与已有链接',()=>{
 const recs=[
  {id:'919cf2e7-1111-4111-8111-111111111111',title:'央广网'},
  {id:'1bb0df15-2222-4222-8222-222222222222',title:'财新'},
  {id:'aaaaaaaa-1111-4111-8111-111111111111',title:'冲突A'},
  {id:'aaaaaaaa-2222-4222-8222-222222222222',title:'冲突B'},
 ];
 const out=linkRecordRefs('见记录（919cf2e7、1bb0df15），跳过 `919cf2e7` 和 [已有](https://example.com/919cf2e7)，冲突 aaaaaaaa 不链。',recs);
 assert.ok(out.includes('[919cf2e7](#prism-record:919cf2e7-1111-4111-8111-111111111111)'));
 assert.ok(out.includes('[1bb0df15](#prism-record:1bb0df15-2222-4222-8222-222222222222)'));
 assert.ok(out.includes('`919cf2e7`'));
 assert.ok(out.includes('[已有](https://example.com/919cf2e7)'));
 assert.ok(out.includes('冲突 aaaaaaaa 不链'));
});
