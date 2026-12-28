import {apiFetch} from './api';
export async function privateApi<T=any>(path:string,body?:unknown,method=body===undefined?'GET':'POST'):Promise<T>{
  const response=await apiFetch(path,{method,...(body!==undefined?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
  const result=await response.json().catch(()=>null);
  if(!response.ok||!result?.success)throw Error(typeof result?.error==='string'?result.error:'The request could not be completed.');
  return result;
}
export async function passkeyAction(path:string,body:Record<string,unknown>={},registration=false){
  const opts=await privateApi(path+'/options',body);
  const lib=await import('@simplewebauthn/browser');
  const response=registration?await lib.startRegistration({optionsJSON:opts.options}):await lib.startAuthentication({optionsJSON:opts.options});
  return privateApi(path+'/verify',{challengeId:opts.challengeId,response});
}
