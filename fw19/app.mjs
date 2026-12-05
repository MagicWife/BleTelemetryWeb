import {UUID,FEATURE_NAMES,FrameStream,TelemetryStats,parseStatus,bytes,hex32,csvText,parseFrame} from './protocol.mjs';
import {UUID as fw19,parseStatus as decodeStatus,parseFrame as decodeFrame,hexBytes,adcNames,parseBattery,chargeNames,commandWithU32s} from './fw19-reference.mjs';
let batteryChar=null;
import {OtaClient,validateFirmware,parseOtaResult,verifyResult,uploadFirmware} from './ota.mjs';
const $=id=>document.getElementById(id),fmt=(x,d=4)=>x===null||x===undefined?'—':Number(x).toFixed(d),nowText=()=>new Date().toLocaleTimeString('zh-CN',{hour12:false});
let device=null,server=null,statusChar=null,dataChar=null,commandChar=null,otaRx=null,otaNotify=null,client=null,status=null,installResult=null,otaBusy=false,connecting=false,demo=false,latest=null,stats=new TelemetryStats(),history=[],recording=false,recorded=[],firmware=null,fileInfo=null,poll=null,disconnectListener=null;
const signals=['2 秒去均值 RMS','2 秒相邻加速度差','200 ms 动作 RMS'];
const packets=[];
let packetId=0;
function showPackets(){
 const matches=packets.filter(p=>!$('filter').value || p.type===$('filter').value).slice(-120).reverse();
 const chosen=(!$('follow').checked && matches.find(p=>String(p.id)===$('packets').value)) || matches[0];
 $('packets').replaceChildren(...matches.map(p=>{
  const option=document.createElement('option');
  option.value=String(p.id);option.textContent=p.time.slice(11,19)+' UTC · '+p.type+' · #'+p.id;
  return option;
 }));
 if(chosen)$('packets').value=String(chosen.id);
 $('packetDetail').textContent=chosen?JSON.stringify(chosen,null,2):'暂无记录';
}
function capture(type,rawHex,result){
 packets.push({id:++packetId,time:new Date().toISOString(),device:demo?'示例':device?.name,type,rawHex,result});
 if(packets.length>2000)packets.shift();
 $('jsonExport').disabled=false;showPackets();
}
let gattQueue=Promise.resolve();
function gatt(fn){const p=gattQueue.then(fn);gattQueue=p.catch(()=>{});return p;}
function log(message){const lines=$('log').textContent.split('\n');lines.push(`[${nowText()}] ${message}`);$('log').textContent=lines.slice(-180).join('\n');$('log').scrollTop=$('log').scrollHeight;}
function badge(id,text,type='muted'){const n=$(id);n.textContent=text;n.className='badge '+type;}
function pendingKey(){return `pethealthai-fw17-ota:${device?.id??'none'}`;}
function pendingTarget(){try{return JSON.parse(localStorage.getItem(pendingKey())??'null');}catch{return null;}}
function persistTarget(target){try{localStorage.setItem(pendingKey(),JSON.stringify(target));}catch{log('浏览器存储不可用，请保存本次文件版本和CRC用于重连核对');}}
function connected(){return !!device?.gatt?.connected;}
function hasFreshData(){return !!latest&&(demo||(connected()&&Date.now()-(stats.lastFreshAt??0)<=Math.max(3000,2.5*(status?.cadenceMs||0))));}
function controls(){
 $('connect').disabled=connecting||connected()||otaBusy;$('disconnect').disabled=!connected()||otaBusy;
 for(const id of ['start','stop','sync','history','diagnostic','diagEvent','power'])$(id).disabled=!connected()||!commandChar||otaBusy||status?.protocol!==7;
 $('refresh').disabled=!connected()||otaBusy;$('otaResult').disabled=!connected()||!otaNotify||otaBusy;
 $('otaStart').disabled=!connected()||!client||otaBusy||!fileInfo||!$('otaConfirm').checked||!installResult||installResult.runningVersion<16;
 $('firmware').disabled=otaBusy;$('otaConfirm').disabled=otaBusy;$('otaAbort').disabled=!otaBusy;$('demo').disabled=connected()||otaBusy||connecting;
}
function clearLive(){latest=null;stats=new TelemetryStats();history=[];stream.reset();render();}
const stream=new FrameStream(frame=>{
 const fresh=stats.accept(frame);
 const raw=Uint8Array.from(frame.rawHex.split(' '),h=>parseInt(h,16));
 const view=new DataView(raw.buffer);
 capture('0x'+frame.kind.toString(16),frame.rawHex,frame.details??decodeFrame(view));
 if(frame.kind===0x33 && raw[6]===3 && raw[7]===2){
  const flags=raw[8],valid=raw[19];
  const values=[0,1,2].map(i=>{
   const n=view.getFloat32(24+4*i,true);
   return (valid & (i===2?2:1)) && Number.isFinite(n)?n:null;
  });
  history.push({values,flags,receivedAt:Date.now()});
  if(history.length>120)history.shift();
  drawChart();
 }
 if(frame.details){const group=frame.details.groups.at(-1);$('details').textContent=group.title+' · '+Object.entries(group.fields).map(([k,v])=>k+' '+v).join(' · ');}
 if(frame.details?.ack && $('ackPower').checked && connected() && !otaBusy){
  const {bootId,sequence}=frame.details.ack;
  writeCommand(commandWithU32s(0x14,[bootId,sequence])).catch(e=>log('电源事件确认失败：'+e.message));
 }
 if(frame.health!==undefined&&frame.health!==null){const labels=[];for(const [bit,label] of [[1,'IMU读取'],[2,'采样时序'],[4,'队列/跳样'],[8,'生命体征'],[32,'存储'],[64,'蓝牙'],[128,'内存'],[256,'看门狗'],[512,'低电压(<3.5V)']])if(frame.health&bit)labels.push(label);$('health').textContent=frame.health?`${hex32(frame.health)} ${labels.join(' / ')}`:'正常 (0x0000)';}
 if(frame.record&&(frame.kind===0x32||fresh)&&recording){
  if(recorded.length>=20000){recording=false;$('record').textContent='开始记录';log('记录达到20000条，已暂停记录；请导出文件');}else{recorded.push(frame);$('record').textContent=`停止记录 (${recorded.length})`;$('export').disabled=false;}
 }
 if(fresh){latest=frame;render();}
 else renderStats();
},e=>{capture("解码异常",e.rawHex??"",e.message);stats.error(e);renderStats();log(`接收检查：${e.message}`);});
function renderStats(){
 $('rxCount').textContent=stats.live;$('freshAge').textContent=stats.lastFreshAt===null?'尚未收到数据':`新记录 ${stats.live-stats.duplicates} · ${((Date.now()-stats.lastFreshAt)/1000).toFixed(1)}秒前`;
 const errors=Object.values(stats.errors).reduce((a,b)=>a+b,0);$('integrity').textContent=stats.frames?`${errors} 个错误`:'—';$('integrityDetail').textContent=`序号缺口 ${stats.sequenceGaps} · 重复 ${stats.duplicates} · 历史 ${stats.history}`;
 $('integrity').style.color=errors?'var(--red)':'var(--green)';
}
function render(){
 renderStats();const f=hasFreshData()?latest:null,r=f?.record;
 $('behavior').textContent=r?.behaviorValid?r.behaviorLabel:'—';$('hr').textContent=r?.heartRate===null||!r?'—':`${r.heartRate} bpm`;$('rr').textContent=r?.respiratoryRate===null||!r?'—':`${r.respiratoryRate} 次/分`;
 $('temperature').textContent=r?.temperatureC===null||!r?'—':`${fmt(r.temperatureC,2)} °C`;$('activity').textContent=r?.activityG===null||!r?'—':`${fmt(r.activityG,5)} g`;
 $('uptime').textContent=r?`${(r.uptimeMs/1000).toFixed(2)} s · #${r.recordId}`:'—';$('radio').textContent=`${r?.rssi===null||!r?'—':r.rssi+' dBm'} / ${status?.batteryAdc??'—'}`;
 drawChart();
}
function drawChart(){
 const i=Number($('signal').value),canvas=$('chart'),ctx=canvas.getContext('2d');if(!ctx)return;
 const width=canvas.clientWidth||600,height=210,dpr=window.devicePixelRatio||1;canvas.width=width*dpr;canvas.height=height*dpr;ctx.scale(dpr,dpr);ctx.clearRect(0,0,width,height);
 const data=history.map(f=>f.values[i]),finite=data.filter(x=>x!==null);let min=finite.length?Math.min(...finite):0,max=finite.length?Math.max(...finite):1;if(max-min<1e-8){max+=.5;min-=.5;}const pad=(max-min)*.12;min-=pad;max+=pad;
 ctx.font='10px system-ui';ctx.fillStyle='#8a9587';ctx.strokeStyle='#edf0e9';ctx.lineWidth=1;
 for(let k=0;k<4;k++){const y=18+k*55;ctx.beginPath();ctx.moveTo(45,y);ctx.lineTo(width-12,y);ctx.stroke();ctx.fillText((max-(max-min)*k/3).toFixed(2),0,y+4);}
 const px=j=>45+(width-60)*j/Math.max(data.length-1,1),py=v=>18+165*(max-v)/(max-min);ctx.strokeStyle='#ed713d';ctx.lineWidth=2;ctx.beginPath();let started=false;
 data.forEach((v,j)=>{if(v===null){started=false;return;}if(!started)ctx.moveTo(px(j),py(v));else ctx.lineTo(px(j),py(v));started=true;});ctx.stroke();
 const last=data.length-1;if(last>=0&&data[last]!==null){ctx.fillStyle='#ed713d';ctx.beginPath();ctx.arc(px(last),py(data[last]),3,0,Math.PI*2);ctx.fill();}
 const lastDiag=history.at(-1);
 const fresh=lastDiag && (demo || connected() && Date.now()-lastDiag.receivedAt<=5000);
 const flags=fresh?lastDiag.flags:0;
 $('wearState').textContent=flags&2?(flags&1?'已佩戴':'未佩戴'):'待判定';
 $('restState').textContent=fresh?(flags&8?'静息':'非静息'):'等待穿戴诊断';
 signals.forEach((_,index)=>{
  $('metric'+index).textContent=fmt(fresh?lastDiag.values[index]:null);
 });
 const value=fresh?lastDiag.values[i]:null;
 $('signalValue').textContent=fmt(value);
 badge('signalValidity',value==null?'暂无有效读数':'有效',value==null?'muted':'');
 $('signalWindow').textContent=i===2?'动作门限 0.66334 m/s²':'绝对静止门限 0.05 m/s²';
}
async function writeCommand(payload){if(otaBusy)throw Error('OTA进行中，遥测命令暂不可用');if(!connected()||!commandChar)throw Error('请先连接设备');await gatt(()=>commandChar.writeValueWithResponse(new Uint8Array(payload)));}
async function refreshStatus(){if(!statusChar||otaBusy)return;const view=await gatt(()=>statusChar.readValue());status=parseStatus(view);if(status.protocol===7)capture("Status",hexBytes(bytes(view)),decodeStatus(view));$('deviceDetail').textContent=`协议v${status.protocol} · MTU ${status.mtu} · ${status.sampleHz}Hz采样`;
 $('transportHint').textContent=status.protocol!==7?`当前协议v${status.protocol}，本页只解析v7遥测；FW16相同新分区可通过下方OTA升级。`:`实时168B · 最小间隔 ${status.cadenceMs} ms / MTU ${status.mtu}${status.mtu<171?'，不足171，特征通知无法发送':'，满足传输要求'} · 通知提交错误 ${status.txDropped} · 离线记录 ${status.storedRecords}`;controls();
 if(batteryChar){const source=batteryChar;try{const bv=await gatt(()=>source.readValue());if(source!==batteryChar)return;const b=parseBattery(bv);capture("Battery",hexBytes(bytes(bv)),b);$('batteryDetail').textContent=(adcNames[b.result]??"未知")+" · ADC "+b.raw+" · 样本年龄 "+(b.age===65535?"未知":b.age+" s");if(source===batteryChar)$('battery').textContent=(b.usable?b.percent+'% · '+b.mv+' mV':'暂无读数')+' · '+(chargeNames[b.charge]??'未知状态');}catch(e){$('batteryDetail').textContent='—';if(source===batteryChar)$('battery').textContent='读取失败 · '+e.message;}}}
async function readInstallResult(){
 if(!otaNotify||otaBusy)throw Error('安装结果暂不可读');installResult=parseOtaResult(await gatt(()=>otaNotify.readValue()));$('runningVersion').textContent=`运行固件：FW${installResult.runningVersion}`;
 const q=verifyResult(installResult,pendingTarget());$('resultInfo').textContent=`${q.message} · 目标FW${installResult.targetVersion} · CRC ${hex32(installResult.targetCrc)} · 尝试${installResult.attempt}`;
 if(q.state==='verified'){progress('已核对安装成功',100);$('otaMessage').textContent=q.message;}else if(q.state==='image-verified'){progress('已核对运行镜像',100);$('otaMessage').textContent=q.message;}
 log(q.message);controls();return installResult;
}
function progress(phase,percent){$('otaPhase').textContent=phase;$('otaPercent').textContent=`${Math.round(percent)}%`;$('progress').value=percent;}
function onDisconnect(){
 if(poll)clearInterval(poll);poll=null;client?.close();badge('connection','已断开','muted');$('batteryDetail').textContent=$('battery').textContent=$('details').textContent='—';batteryChar=null;statusChar=dataChar=commandChar=otaRx=otaNotify=null;server=null;controls();
 render();log(otaBusy?'OTA连接已断开：等待手动重连核对，不能据此判成功':'蓝牙已断开');
}
async function connect(){
 if(!navigator.bluetooth)throw Error('当前浏览器不支持Web Bluetooth；请使用桌面Chrome/Edge');connecting=true;controls();
 try{
  if(disconnectListener&&device)device.removeEventListener('gattserverdisconnected',disconnectListener);
  device=await navigator.bluetooth.requestDevice({filters:[{namePrefix:'Petvewi'}],optionalServices:[UUID.service,UUID.otaService]});demo=false;clearLive();status=null;installResult=null;client=null;otaRx=otaNotify=null;
  $('deviceName').textContent=device.name??'Petvewi';badge('connection','正在连接','warn');disconnectListener=onDisconnect;device.addEventListener('gattserverdisconnected',disconnectListener);
  server=await device.gatt.connect();const svc=await server.getPrimaryService(UUID.service);statusChar=await svc.getCharacteristic(UUID.status);commandChar=await svc.getCharacteristic(UUID.command);dataChar=await svc.getCharacteristic(UUID.data);
  batteryChar=await svc.getCharacteristic(fw19.battery).catch(()=>null);
  dataChar.addEventListener('characteristicvaluechanged',e=>stream.push(e.target.value));await dataChar.startNotifications();await refreshStatus();
  try{
   const ota=await server.getPrimaryService(UUID.otaService);otaRx=await ota.getCharacteristic(UUID.otaRx);otaNotify=await ota.getCharacteristic(UUID.otaNotify);
   client=new OtaClient(packet=>gatt(()=>otaRx.writeValueWithResponse(packet)));otaNotify.addEventListener('characteristicvaluechanged',e=>client?.receive(e.target.value));await otaNotify.startNotifications();await readInstallResult();
  }catch(e){log(`OTA服务或只读安装结果不可用：${e.message}`);client=null;}
  badge('connection','蓝牙已连接','');$('environment').className='notice';$('environment').textContent='设备已连接。所有数据在本机处理；先观察窗口有效性，再开始记录或升级。';log(`连接 ${device.name}；协议v${status.protocol} / MTU${status.mtu}`);
  if(fileInfo)validateSelection();poll=setInterval(()=>{if(!otaBusy&&$('autoStatus').checked)refreshStatus().catch(e=>log(`状态读取：${e.message}`));},5000);
 }catch(e){if(connected())device.gatt.disconnect();throw e;}finally{connecting=false;controls();}
}
function validateSelection(){
 fileInfo=null;if(!firmware){controls();return;}try{fileInfo=validateFirmware(firmware,status?`Petvewi${status.deviceId}`:null);$('fileInfo').textContent=`${fileInfo.deviceName} · FW${fileInfo.version} · ${fileInfo.length.toLocaleString()}字节 · ${fileInfo.sectors}扇区 · CRC ${hex32(fileInfo.crc)} · 布局 ${hex32(fileInfo.layout)}`;}catch(e){$('fileInfo').textContent=e.message;log(`镜像检查：${e.message}`);}controls();
}
async function startOta(){
 if(!fileInfo||!$('otaConfirm').checked||!connected()||!client||otaBusy)throw Error('请连接设备、选择有效应用镜像并勾选升级确认');
 await refreshStatus();const preexisting=await readInstallResult();validateFirmware(firmware,`Petvewi${status.deviceId}`);otaBusy=true;controls();
 const connectionDevice=device;const activeClient=client;log('开始OTA：逐扇区擦除、顺序写入，每条应答匹配后继续；不自动重发写命令');
 try{
  const target=await uploadFirmware(activeClient,firmware,{deviceName:`Petvewi${status.deviceId}`,mtu:status.mtu,runningVersion:preexisting.runningVersion,preexistingResult:preexisting,onProgress:p=>{progress({erase:'擦除暂存扇区',write:'写入应用镜像',commit:'提交校验与重启'}[p.phase],p.percent);$('otaMessage').textContent=p.phase==='write'?`${p.done.toLocaleString()} / ${p.total.toLocaleString()} 字节；逐包ACK已校验`:p.phase==='erase'?`${p.done} / ${p.total} 扇区，只擦除C暂存区`:'等待设备校验镜像并重启';},onCommit:t=>persistTarget({...t,deviceId:connectionDevice.id,requestedAt:Date.now()})});
  progress('已提交，待重连核对',95);$('otaMessage').textContent=`${target.acknowledged?'设备已确认提交':'最后应答未收到，安装状态未知'}。请重新连接同一设备，读取安装结果；上传完成不等于安装成功。`;log('传输结束，保留目标版本与CRC，等待重连核对');
 }catch(e){progress('升级中止 / 未确认',Number($('progress').value));$('otaMessage').textContent=`${e.message}。未确认安装成功；未提交时设备约10秒超时恢复采样。重新上传将从头擦写。`;log(`OTA：${e.message}`);}
 finally{otaBusy=false;$('otaConfirm').checked=false;controls();}
}
function download(name,text,type){const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function exportData(){
 if(!recorded.length)return;const rows=[['received_at_utc','kind','frame_sequence','device_id','record_id','uptime_ms','utc_seconds','behavior','heart_bpm','resp_per_min','temperature_C','activity_g','schema','history_samples','feature_flags',...FEATURE_NAMES,'frame_hex']];
 for(const f of recorded){const r=f.record;rows.push([new Date(f.receivedAt).toISOString(),f.kind===0x32?'history':'live',f.sequence,r.deviceId,r.recordId,r.uptimeMs,r.timeValid?r.utcSeconds:'',r.behavior,r.heartRate,r.respiratoryRate,r.temperatureC,r.activityG,f.schema??'',f.samples??'',f.flags??'',...FEATURE_NAMES.map((_,i)=>f.usable?.[i]?f.values[i]:''),f.rawHex]);}
 download(`Petvewi_${Date.now()}.csv`,csvText(rows),'text/csv;charset=utf-8');log(`已导出 ${recorded.length} 条记录，含原始HEX和有效特征`);
}
function bind(id,fn){$(id).addEventListener('click',()=>Promise.resolve().then(fn).catch(e=>{log(e.message);$('environment').textContent=e.message;$('environment').className='notice warn';}));}
signals.forEach((name,i)=>{const o=document.createElement('option');o.value=i;o.textContent=name;$('signal').append(o);});
$('filter').addEventListener('change',showPackets);
$('follow').addEventListener('change',showPackets);
$('packets').addEventListener('change',()=>{$('follow').checked=false;showPackets();});
bind('jsonExport',()=>download('FW19-records.json',JSON.stringify(packets,null,2),'application/json'));
bind('diagEvent',()=>writeCommand([7,3]));
bind('connect',connect);bind('disconnect',()=>device?.gatt.disconnect());for(const id of ['start','stop','history'])bind(id,()=>writeCommand([Number($(id).dataset.command)]));bind('refresh',refreshStatus);bind('sync',()=>{const b=new Uint8Array(5);b[0]=6;new DataView(b.buffer).setUint32(1,Math.floor(Date.now()/1000),true);return writeCommand(b);});bind('power',()=>writeCommand([0x15]));bind('diagnostic',()=>writeCommand([7,2]));
bind('otaStart',startOta);bind('otaResult',readInstallResult);bind('otaAbort',()=>{client?.close('用户中止并断开');device?.gatt.disconnect();});
bind('record',()=>{recording=!recording;$('record').textContent=recording?`停止记录 (${recorded.length})`:'继续记录';log(recording?'开始记录有效解析帧，静息/预热无效特征导出为空':'已暂停记录，可导出CSV');});bind('export',exportData);bind('clearLog',()=>{$('log').textContent='';});
bind('demo',async()=>{demo=true;clearLive();const text=await(await fetch('sample.hex')).text();stream.push(Uint8Array.from((text.trim()+' A5 07 33 20 D5 1A 03 02 06 00 00 00 FF FF FF FF 00 00 00 03 C8 55 12 00 2B 8C D4 3B A0 14 E2 3B DA 1B AA 3B FC 03 A2 2D').split(/\s+/),h=>parseInt(h,16)));$('deviceName').textContent='Petvewi'+latest.record.deviceId;$('deviceDetail').textContent='固件参考帧 · 非实时设备';badge('connection','示例数据 / 未连接','warn');$('environment').textContent='当前展示固件生成的示例帧，不是实时蓝牙接收。OTA仅在连接真实设备后可用。';$('environment').className='notice warn';log('载入FW19 交接包中的168B参考帧');});
// Register an async file handler once; changing files while OTA is running is disabled.
$('firmware').addEventListener('change',async e=>{try{firmware=e.target.files[0]?new Uint8Array(await e.target.files[0].arrayBuffer()):null;validateSelection();}catch(err){log(err.message);}});
$('otaConfirm').addEventListener('change',controls);$('signal').addEventListener('change',drawChart);window.addEventListener('resize',drawChart);
setInterval(()=>{if(latest||history.length)render();else renderStats();},1000);window.addEventListener('beforeunload',e=>{if(otaBusy||recorded.length&&recording){e.preventDefault();e.returnValue='';}});
if(!window.isSecureContext){$('environment').textContent='当前不是安全上下文。请通过HTTPS或 http://localhost 打开，Web Bluetooth无法在此运行。';$('environment').className='notice warn';}else if(!navigator.bluetooth){$('environment').textContent='当前浏览器不支持Web Bluetooth。可载入示例查看；连接真机请使用桌面Chrome/Edge。';$('environment').className='notice warn';}
render();controls();
