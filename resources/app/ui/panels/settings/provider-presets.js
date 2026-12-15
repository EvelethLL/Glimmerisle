// Presets are server-owned metadata. This form only collects the selected
// provider and never reads credentials or automatically calls a model service.
import { ACP_COMPLIANCE_WARNING, parseCliArgs, providerEndpointIdentity } from './model-catalog-data.js';

const ACP_PRESETS = [
  {
    id: 'antigravity',
    name: 'Antigravity CLI（Gemini / Claude 等）',
    displayName: 'Antigravity ACP',
    slug: 'antigravity',
    command: '',
    args: 'acp --sandbox --disable-telemetry --include-default-customizations=false',
  },
  {
    id: 'custom',
    name: '其他本地 ACP 客户端',
    displayName: '本地 ACP',
    slug: 'local-acp',
    command: '',
    args: 'acp',
  },
];

export function mountProviderPresets({host,name,base,key,request}){
  const doc=host.ownerDocument,el=(tag,cls,value)=>{const n=doc.createElement(tag);if(cls)n.className=cls;if(value!==undefined)n.textContent=value;return n;};
  const root=el('div','provider-preset-form'),tabs=el('div','provider-preset-tabs'),presetPanel=el('div','provider-preset-picker'),choice=el('select'),extra=el('div','provider-preset-extra'),note=el('p','provider-preset-note'),keyHint=el('small','provider-preset-key-hint'),advanced=el('details','provider-preset-advanced'),status=el('p','provider-preset-status'),retry=el('button','','重试读取预设');
  const nameWrap=name.closest('label'),baseWrap=base.closest('label'),keyWrap=key.closest('label');
  let mode='custom',presets=[],selected='',disposed=false,flight=null,ticket=0,custom={name:name.value,base:base.value},presetAdvanced=false;
  const drafts=new Map(),inputs=new Map();root.dataset.mode=mode;tabs.setAttribute('role','group');tabs.setAttribute('aria-label','渠道接入方式');
  const presetTab=tab('提供商预设','preset'),customTab=tab('自定义 API','custom'),acpTab=tab('本地 ACP','acp');
  function tab(label,value){const b=el('button','',label);b.type='button';b.setAttribute('aria-pressed',String(mode===value));b.addEventListener('click',()=>switchMode(value));tabs.append(b);return b;}
  choice.setAttribute('aria-label','模型提供商');
  status.setAttribute('role','status');note.setAttribute('role','status');retry.type='button';retry.hidden=true;retry.addEventListener('click',()=>void load());
  const chooseLabel=el('label','provider-preset-choice');chooseLabel.append(el('span','','提供商'),choice);presetPanel.append(chooseLabel,status,retry,extra,note);

  // Local ACP panel
  const acpPanel=el('div','acp-panel');
  const acpWarning=el('p','acp-compliance-notice',ACP_COMPLIANCE_WARNING);acpWarning.setAttribute('role','note');
  const acpPresetWrap=el('label','provider-preset-choice');
  const acpPresetSelect=el('select');acpPresetSelect.setAttribute('aria-label','ACP 客户端预设');
  for(const item of ACP_PRESETS){const opt=el('option','',item.name);opt.value=item.id;acpPresetSelect.append(opt);}
  acpPresetWrap.append(el('span','','ACP 客户端'),acpPresetSelect);

  const acpField=(labelText,placeholder,value='')=>{
    const wrap=el('label','setting-field');wrap.append(el('span','',labelText));
    const input=el('input');input.type='text';input.placeholder=placeholder;input.value=value;
    wrap.append(input);return {wrap,input};
  };
  const acpSlug=acpField('渠道标识（acp:// 后的唯一名称）','如：antigravity 或 local-acp',ACP_PRESETS[0].slug);
  const acpCmd=acpField('CLI 命令路径','留空自动检测 agy；或填写本地 CLI 路径 / 命令',ACP_PRESETS[0].command);
  const acpArgs=acpField('启动参数','例如：acp --sandbox --disable-telemetry',ACP_PRESETS[0].args);
  const acpDetectRow=el('div','acp-detect-row');
  const acpDetectBtn=el('button','','检测本地环境');acpDetectBtn.type='button';
  const acpDetectStatus=el('p','acp-detect-status');acpDetectStatus.setAttribute('role','status');
  acpDetectRow.append(acpDetectBtn,acpDetectStatus);
  acpPanel.append(acpWarning,acpPresetWrap,acpSlug.wrap,acpCmd.wrap,acpArgs.wrap,acpDetectRow);
  acpPanel.hidden=true;

  const acpDrafts=new Map();
  let acpSelected=ACP_PRESETS[0].id;
  function applyAcpPreset(nextId){
    const p=ACP_PRESETS.find(item=>item.id===nextId)||ACP_PRESETS[0];
    const draft=acpDrafts.get(p.id);
    name.value=draft?.name??p.displayName;
    acpSlug.input.value=draft?.slug??p.slug;
    acpCmd.input.value=draft?.command??p.command;
    acpArgs.input.value=draft?.args??p.args;
    acpDetectStatus.textContent='';delete acpDetectStatus.dataset.ok;
  }
  acpPresetSelect.addEventListener('change',()=>{
    acpDrafts.set(acpSelected,{name:name.value,slug:acpSlug.input.value,command:acpCmd.input.value,args:acpArgs.input.value});
    acpSelected=acpPresetSelect.value;
    applyAcpPreset(acpSelected);
  });
  acpDetectBtn.addEventListener('click',async()=>{
    acpDetectBtn.disabled=true;acpDetectStatus.textContent='正在检测本机 ACP 环境…';delete acpDetectStatus.dataset.ok;
    try{
      const slug=acpSlug.input.value.trim().toLowerCase()||'antigravity';
      const res=await request('POST','/api/acp/detect',{preset:acpSelected,baseUrl:`acp://${slug}`,command:acpCmd.input.value.trim(),args:parseCliArgs(acpArgs.input.value)});
      acpDetectStatus.dataset.ok=String(Boolean(res?.binaryFound));
      acpDetectStatus.textContent=res?.binaryFound?`已检测到：${res.binaryPath}`:(res?.error||'未检测到可用的本地 ACP CLI');
    }catch(error){
      acpDetectStatus.dataset.ok='false';
      acpDetectStatus.textContent=`检测失败：${error.message||error}`;
    }finally{
      acpDetectBtn.disabled=false;
    }
  });

  advanced.append(el('summary','','地址与名称'),nameWrap,baseWrap);keyWrap.classList.add('provider-preset-key');keyWrap.append(keyHint);key.autocomplete='new-password';key.setAttribute('aria-label','API Key');key.dataset.managerKey='';
  root.append(tabs,presetPanel,acpPanel,keyWrap,advanced);host.replaceChildren(root);
  function current(){return presets.find(p=>p.id===selected);}
  function remember(){
    if(mode==='custom')custom={name:name.value,base:base.value};
    else if(mode==='acp')acpDrafts.set(acpSelected,{name:name.value,slug:acpSlug.input.value,command:acpCmd.input.value,args:acpArgs.input.value});
    else if(selected)drafts.set(selected,{name:name.value,base:base.value,fields:Object.fromEntries([...inputs].map(([id,input])=>[id,input.value])),advanced:advanced.open});
  }
  function clearSecret(){key.type='password';key.value='';}
  function switchMode(next){if(disposed||mode===next)return;remember();clearSecret();mode=next;root.dataset.mode=mode;
    presetTab.setAttribute('aria-pressed',String(mode==='preset'));
    customTab.setAttribute('aria-pressed',String(mode==='custom'));
    acpTab.setAttribute('aria-pressed',String(mode==='acp'));
    presetPanel.hidden=mode!=='preset';
    acpPanel.hidden=mode!=='acp';
    keyWrap.hidden=mode==='acp';
    baseWrap.hidden=mode==='acp';
    if(mode==='custom'){name.value=custom.name;base.value=custom.base;base.placeholder='https://example.com/v1';advanced.open=true;key.placeholder='输入 API Key';keyHint.textContent='';}
    else if(mode==='acp'){advanced.open=true;keyHint.textContent='';applyAcpPreset(acpSelected);}
    else{void load();applyPreset();} }
  function template(p,values){return String(p?.baseUrl||'').replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g,(_all,id)=>values[id]?.trim()?encodeURIComponent(values[id].trim()):'{'+id+'}');}
  function updateHint(){const p=current();if(mode!=='preset'||!p){keyHint.textContent='';return;}const env=p.apiKeyEnv;
    const values=Object.fromEntries([...inputs].map(([id,input])=>[id,input.value.trim()])),expected=template(p,values);
    const matching=p.status!=='gateway'&&!(p.fields||[]).some(field=>field.required&&!values[field.key])&&!expected.includes('{')&&!!providerEndpointIdentity(expected)&&providerEndpointIdentity(base.value)===providerEndpointIdentity(expected);
    key.placeholder=p.configured&&matching?'留空使用服务器中已配置的密钥':'输入 API Key';
    keyHint.textContent=p.configured&&matching?`已检测到 ${env||'提供商环境变量'}，留空即可使用。`:env&&matching?`也可在启动 Glimmerisle 前设置 ${env}。`:'密钥可稍后填写。';
  }
  function applyPreset(){const p=current(),draft=drafts.get(selected);inputs.clear();extra.replaceChildren();note.textContent=p?.note||'';note.dataset.gateway=String(p?.status==='gateway');
    name.value=draft?.name??p?.name??'';base.value=draft?.base??(p?.status==='gateway'?'':p?.baseUrl||'');
    for(const field of p?.fields||[]){const row=el('label','setting-field'),input=el('input');row.append(el('span','',field.label+(field.required?' *':'')),input);input.type='text';input.placeholder=field.placeholder||'';input.value=draft?.fields?.[field.key]||'';input.dataset.previous=input.value;input.required=field.required===true;input.setAttribute('aria-label',field.label);inputs.set(field.key,input);extra.append(row);input.addEventListener('input',()=>{const old=template(p,Object.fromEntries([...inputs].map(([id,n])=>[id,n.dataset.previous??n.value])));if(!base.value||base.value===old||base.value===p.baseUrl||base.value.includes('{'))base.value=template(p,Object.fromEntries([...inputs].map(([id,n])=>[id,n.value])));input.dataset.previous=input.value;clearSecret();updateHint();});}
    if(p?.status==='gateway'){note.textContent=p.note||'此提供商的原生接口暂不能直连，请填写兼容 OpenAI 的网关地址。';advanced.open=true;base.placeholder='兼容 OpenAI 的网关地址';}
    else{advanced.open=draft?.advanced??presetAdvanced;base.placeholder=p?.baseUrl||'https://example.com/v1';}
    updateHint();
  }
  function renderChoices(){choice.replaceChildren();const empty=el('option','',presets.length?'选择提供商':'暂无提供商预设');empty.value='';choice.append(empty);
    for(const [kind,label]of [['ready','直接接入'],['gateway','需兼容网关']]){const group=el('optgroup');group.label=label;for(const p of presets.filter(p=>(p.status==='gateway'?'gateway':'ready')===kind)){const item=el('option','',p.name);item.value=p.id;group.append(item);}if(group.childElementCount)choice.append(group);}
    choice.value=selected;choice.disabled=!presets.length;status.textContent='';
  }
  async function load(){if(disposed||presets.length)return;if(flight)return flight;const version=++ticket;status.textContent='正在读取提供商预设…';retry.hidden=true;
    flight=(async()=>{try{const result=await request('GET','/api/providers/presets');if(disposed||version!==ticket||!root.isConnected)return;presets=(result.presets||[]).filter(p=>p&&typeof p.id==='string'&&typeof p.name==='string');renderChoices();if(mode==='preset'&&selected)applyPreset();}
      catch(error){if(!disposed&&version===ticket){status.textContent='预设读取失败，可重试或使用自定义 API。';retry.hidden=false;}}
      finally{if(version===ticket)flight=null;}})();return flight;
  }
  choice.addEventListener('change',()=>{remember();clearSecret();selected=choice.value;applyPreset();});base.addEventListener('input',updateHint);advanced.addEventListener('toggle',()=>{if(mode==='preset'&&current()?.status!=='gateway')presetAdvanced=advanced.open;});
  presetPanel.hidden=true;advanced.open=true;
  return{root,clearSecret,payload(){if(disposed)throw Error('添加渠道窗口已关闭');
    if(mode==='acp'){
      const slug=acpSlug.input.value.trim().toLowerCase();
      if(!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug))throw Error('ACP 渠道标识只能包含字母、数字、点、下划线或短横线');
      const command=acpCmd.input.value.trim();
      if(acpSelected==='custom'&&!command)throw Error('请填写本地 ACP CLI 命令路径');
      const args=parseCliArgs(acpArgs.input.value);
      return{displayName:name.value.trim()||(acpSelected==='antigravity'?'Antigravity ACP':'本地 ACP'),protocol:'acp',baseUrl:`acp://${slug}`,acp:{preset:acpSelected,command,args,defaultThoughtLevel:'medium'}};
    }
    const value={displayName:name.value.trim(),baseUrl:base.value.trim(),apiKey:key.value.trim()};if(mode==='custom')return value;const p=current();if(!p)throw Error('请选择模型提供商');const values=Object.fromEntries([...inputs].map(([id,input])=>[id,input.value.trim()]));for(const field of p.fields||[])if(field.required&&!values[field.key])throw Error('请填写'+field.label);if(p.status==='gateway'&&!value.baseUrl)throw Error('请填写兼容 OpenAI 的网关地址');if(!value.baseUrl||value.baseUrl.includes('{'))throw Error('请填写完整的接口地址');return{...value,presetId:p.id,presetFields:values};},dispose(){disposed=true;++ticket;clearSecret();drafts.clear();acpDrafts.clear();inputs.clear();}};
}
