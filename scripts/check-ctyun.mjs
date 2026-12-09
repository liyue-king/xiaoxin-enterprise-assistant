// Uses only a synthetic prompt. Never prints credentials, headers or raw error bodies.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import dotenv from 'dotenv';
const cfg=dotenv.parse(fs.readFileSync(new URL('../.tmp/ctyun.env',import.meta.url)));
const start=Date.now();
let result;
try {
 const res=await fetch(`${cfg.LLM_BASE_URL.replace(/\/$/,'')}/chat/completions`,{
  method:'POST',redirect:'error',
  headers:{'Content-Type':'application/json','Authorization':`Bearer ${cfg.LLM_API_KEY}`,'User-Agent':'EnterpriseAssistant-CompatibilityCheck/1.0'},
  body:JSON.stringify({model:cfg.LLM_MODEL,messages:[{role:'system',content:'Return only a JSON object with ok set to true. No other text.'},{role:'user',content:'Connectivity test. Return {"ok":true}.'}],temperature:0,max_tokens:200,response_format:{type:'json_object'},stream:false}),
  signal:AbortSignal.timeout(Number(cfg.LLM_TIMEOUT_MS)||30000)
 });
 const data=await res.json().catch(()=>({}));
 let parsed=null;try{parsed=JSON.parse(data.choices?.[0]?.message?.content||'')}catch{}
 result={ok:res.ok&&parsed?.ok===true,httpStatus:res.status,model:cfg.LLM_MODEL,jsonOutputValid:parsed?.ok===true,finishReason:data.choices?.[0]?.finish_reason||null,errorCode:typeof data.error?.code==='string'?data.error.code.replace(/[^a-zA-Z0-9_.-]/g,'').slice(0,60):null,elapsedMs:Date.now()-start};
}catch(e){result={ok:false,errorType:e.name,networkCode:e.cause?.code||null,elapsedMs:Date.now()-start}}
fs.writeFileSync(new URL('../.tmp/ctyun-check.json',import.meta.url),JSON.stringify(result,null,2));
console.log(JSON.stringify(result,null,2));
process.exitCode=result.ok?0:1;
