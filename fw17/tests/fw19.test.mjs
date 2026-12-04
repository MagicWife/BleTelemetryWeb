import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseFrame, parseStatus} from '../protocol.mjs';
import {parseBattery} from '../fw19-reference.mjs';
const {vectors}=JSON.parse(readFileSync(new URL('./fw19-fixtures.json',import.meta.url)));
for(const vector of vectors){
  test(vector.name,()=>{
    const data=Uint8Array.from(vector.hex.split(' '),byte=>parseInt(byte,16));
    if(vector.reject){assert.throws(()=>parseFrame(data));return;}
    if(vector.characteristic==='Status'){
      const status=parseStatus(data);
      assert.equal(status.cadenceMs,vector.fields.cadence);
      assert.equal(Number(status.deviceId),vector.fields.id);
    }else if(vector.characteristic==='Battery'){
      const battery=parseBattery(new DataView(data.buffer));
      for(const [key,value] of Object.entries(vector.fields))assert.equal(battery[key],value);
    }else{
      const frame=parseFrame(data);
      assert.equal(frame.kind,vector.fields.type);
      if(vector.name==='live_partial'){assert(frame.usable[0]);assert(!frame.usable[3]);}
      if(vector.name==='live_gated')assert(frame.usable.every(value=>!value));
      if(frame.kind===0x43)assert(frame.details.ack);
    }
  });
}
