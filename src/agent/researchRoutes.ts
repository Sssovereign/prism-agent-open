import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Supervisor } from './supervisor.js';
import { ApiError } from '../../contracts/errors.js';
import { ok } from '../http.js';
import { collectCachedMcpTools } from './mcpManager.js';
import type { ResearchMode, ResearchModelChoice, ResearchSourceFileInput, ResearchSourceInput, ResearchSubject, ResearchCriterionInput } from '../../contracts/research.js';

export function registerResearchRoutes(app: FastifyInstance, supervisor: Supervisor, auth: (req: FastifyRequest) => {userId:string}, deps:{updates?:{assertEntryOpen():void}}={}): void {
  const research=supervisor.research;
    app.post<{Params:{projectId:string};Body:{mode:ResearchMode;objective?:string;rounds?:number;models:Record<string,ResearchModelChoice>;sources?:ResearchSourceInput[];sourceFiles?:ResearchSourceFileInput[];sourceRunId?:string;decision?:{proposition:string;candidates:Array<{id?:string;text:string}>};subject?:ResearchSubject;criteria?:ResearchCriterionInput[];objections?:Array<{target?:unknown;text:string}>;methods?:string[];mcpToolIds?:string[];attachmentIds?:string[]}}>('/api/v1/projects/:projectId/research',async(req,reply)=>{
    deps.updates?.assertEntryOpen();
    const {userId}=auth(req),session=(req as unknown as {session:{sessionId:string}}).session;
    if(!req.body || (typeof req.body.objective!=='string' && !(req.body.objective===undefined && req.body.mode==='jury' && req.body.sourceRunId===undefined)))throw new ApiError('VALIDATION_FAILED','请填写研究议题');
    if(req.body.sourceRunId!==undefined && (typeof req.body.sourceRunId!=='string'||!req.body.sourceRunId.trim()))throw new ApiError('VALIDATION_FAILED','复核来源无效');
    const {mode,objective,rounds,models,sources,sourceFiles,sourceRunId,decision,subject,criteria,objections,methods,mcpToolIds,attachmentIds}=req.body;
    if(sources!==undefined&&!Array.isArray(sources))throw new ApiError('VALIDATION_FAILED','共同资料须为列表');
    if(objections!==undefined&&(!Array.isArray(objections)||objections.some(entry=>!entry||typeof entry.text!=='string')))throw new ApiError('VALIDATION_FAILED','异议须为包含文字和目标的列表');
    for(const [label,list] of [['分析方法',methods],['MCP 工具',mcpToolIds]] as const){
      if(list!==undefined&&(!Array.isArray(list)||list.some(item=>typeof item!=='string'||!item.trim())))throw new ApiError('VALIDATION_FAILED',label+'须为非空名称组成的列表');
    }
    // 文件引用在run创建前由服务端受控读取并切段成普通资料；协议层对来源无感知
    const imported=await research.expandSourceFiles(req.params.projectId,userId,sourceFiles);
    // 只传公开创建字段，兼容旧协议的内部选项不由 HTTP 请求决定。
    const result=research.create({userId,sessionId:session.sessionId,projectId:req.params.projectId,
      mode,objective,rounds,models,sourceRunId,decision,subject,criteria,objections,methods,mcpToolIds,attachmentIds,sources:[...(sources??[]),...imported]});
    return ok(req,reply,result,201);
  });
  app.post<{Params:{projectId:string};Body:ResearchSourceFileInput}>('/api/v1/projects/:projectId/research/subject-file',async(req,reply)=>{
    const {userId}=auth(req);
    return ok(req,reply,await research.importSubjectFile(req.params.projectId,userId,req.body));
  });
  /** 研究MCP候选清单：只读声明工具（hint只是资格线；实际放行以发起时勾选为准）。 */
  app.get('/api/v1/research/mcp-candidates',async(req,reply)=>{
    const {userId}=auth(req);
    return ok(req,reply,{tools:collectCachedMcpTools(supervisor.opts.db,userId).filter(t=>t.readOnly).map(({qualifiedName,serverName,toolName,description})=>({qualifiedName,serverName,toolName,description}))});
  });
  app.get<{Params:{runId:string}}>('/api/v1/runs/:runId/research',async(req,reply)=>{
    research.owned(req.params.runId,auth(req).userId);
    const data=research.inspect(req.params.runId) as Record<string,unknown>;
    // 验证器只取投影视图，不含每次变化的 requestId。先鉴权；不允许共享缓存保存私有正文。
    const tag=createHash('sha256').update(JSON.stringify(data)).digest('hex');
    reply.header('ETag',`W/"${tag}"`).header('Cache-Control','private, no-store');
    if(req.headers['if-none-match']?.split(',').some(value=>value.trim()==='*'||value.trim().replace(/^W\//,'')===`"${tag}"`))return reply.code(304).send();
    return ok(req,reply,data);
  });
  app.post<{Params:{runId:string}}>('/api/v1/runs/:runId/research/summarize',async(req,reply)=>{
    deps.updates?.assertEntryOpen();
    research.owned(req.params.runId,auth(req).userId);research.requestSummary(req.params.runId);
    return ok(req,reply,{accepted:true});
  });
  app.get<{Params:{runId:string}}>('/api/v1/runs/:runId/research/export',async(req,reply)=>{
    research.owned(req.params.runId,auth(req).userId);
    return reply.header('Content-Type','application/json; charset=utf-8').header('Content-Disposition',`attachment; filename="research-${req.params.runId}.json"`).send(JSON.stringify(research.inspect(req.params.runId),null,2));
  });
}
