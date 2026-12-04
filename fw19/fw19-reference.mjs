
export const UUID = Object.fromEntries(Object.entries({
  service: 0, status: 1, data: 2, command: 3, battery: 5,
}).map(([key, n]) => [key, 'e12a000' + n + '-7d9b-4f2c-8a3e-5b6c7d8e9f10']));
export const hex = (value, width = 2) => '0x' + value.toString(16).padStart(width, '0').toUpperCase();
export const bytes = (view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
export const hexBytes = (array) => Array.from(array, (n) => hex(n).slice(2)).join(' ');

export function crc16(array) {
  let crc = 0xffff;
  for (const byte of array) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc;
}

const num = (d) => ({
  u8: (i) => d.getUint8(i),
  u16: (i) => d.getUint16(i, true),
  u32: (i) => d.getUint32(i, true),
  f32: (i) => d.getFloat32(i, true),
});
const has = (value, mask) => Boolean(value & mask);
const bitList = (value, names) => names.filter((name, bit) => name && has(value, 2 ** bit)).join('、') || '无';
const enumValue = (value, names) => names[value] === undefined ? '未知 (' + value + ')' : names[value] + ' (' + value + ')';
const valid = (value, flag, units = '') => flag ? String(value) + units : '无效（字段值 ' + value + '）';
const rule = (value) => enumValue(value, {0: '未知／未佩戴', 2: '静息', 6: '睡眠', 7: '活动'});
const group = (title, fields) => ({title, fields});

export const chargeNames = ['未充电', '充电中', '充电完成', '异常'];
export const adcNames = ['有效', '尚无结果／忙', '超时', '量程饱和', '换算电压超范围', '样本过期', '转换异常'];

export function parseBattery(d) {
  if (d.byteLength !== 16 || d.getUint8(0) !== 1) throw new Error('Battery 格式应为 schema 1 / 16 B');
  const {u8, u16} = num(d);
  const [schema, result, charge, percent] = [u8(0), u8(1), u8(2), u8(3)];
  const [mv, raw, min, max, count, flags, age] = [u16(4), u16(6), u16(8), u16(10), u8(12), u8(13), u16(14)];
  const usable = result === 0 && percent <= 100 && mv > 0;
  return {usable, charge, mv, percent, raw, result, age, groups: [group('Battery · 0x0005', {
    schema, 'ADC 状态': enumValue(result, adcNames), '充电状态': enumValue(charge, chargeNames),
    '电量估计': valid(percent, usable, '%'), '电池电压': valid(mv, usable, ' mV'),
    'ADC 平均原码': raw, '最小原码': min, '最大原码': max, '样本数': count,
    '采样标志': hex(flags) + ' · ' + bitList(flags, ['驱动有效', null, '饱和', '初始化失败', '超时', '转换异常', '忙', 'ADC 已关闭']),
    '样本年龄': age === 0xffff ? '未知' : age + ' s',
  })]};
}

export function parseStatus(d) {
  if (d.byteLength < 32 || d.getUint8(0) !== 7) throw new Error('Status 应为 v7，至少 32 B');
  const {u8, u16, u32} = num(d);
  const id = u16(18), mtu = u16(10), cadence = u16(20), sampleHz = u16(8);
  const fields = {
    '协议版本': u8(0), '连接状态': enumValue(u8(1), ['未连接', '已连接', '推流']),
    '兼容电池 ADC': u16(2), '历史条数': u32(4), '板端采样率': sampleHz + ' Hz',
    'ATT MTU': mtu, '实时帧长度': u16(12) + ' B', '历史帧长度': u16(14) + ' B',
    '实时频率码': u8(16), '实时通知最小间隔': cadence + ' ms', '设备编号': id,
    '能力位': hex(u8(17)) + ' · ' + bitList(u8(17), ['快照', '32 B 历史', '体表温度', '1 Hz 低功耗', '持久记录 ID', '全量历史', '采样 UTC', '诊断']),
    '基础记录修订': u8(22), '传输修订': u8(23), '通知提交错误计数': u32(24),
    '通知忙': u8(28), '实际推流状态': u8(29), 'ADC 编码': u8(30), '身份扩展版本': u8(31),
  };
  if (d.byteLength > 32) fields['额外字节'] = hexBytes(bytes(d).subarray(32));
  return {id, mtu, cadence, sampleHz, groups: [group('Status · 0x0001', fields)]};
}

function record(d) {
  const {u8, u16, u32} = num(d);
  const flags = u8(12), hr = u8(14), rr = u8(15), confidence = u8(16);
  const rssi = d.getInt8(17), device = String.fromCharCode(...bytes(d).subarray(25, 28));
  const expected = u16(30), calculated = crc16(bytes(d).subarray(0, 30));
  if (expected !== calculated) throw new Error('基础记录 CRC 错误，期待 ' + hex(calculated, 4) + '，收到 ' + hex(expected, 4));
  return {
    recordId: u32(0),
    details: group('基础记录', {
      '记录 ID': u32(0), '采样 uptime': u32(4) + ' ms',
      '采样 UTC': has(flags, 16) ? new Date(u32(8) * 1000).toISOString() : valid(u32(8), false),
      '状态标志': hex(flags) + ' · ' + bitList(flags, ['绝对静止', '状态有效', 'HR 有效', 'RR 有效', 'UTC 有效', '温度有效', 'RSSI 有效', '活动量有效']),
      '规则状态': has(flags, 2) ? rule(u8(13)) : valid(u8(13), false),
      '心率': valid(hr, has(flags, 4) && hr !== 255, ' 次/min'),
      '呼吸率': valid(rr, has(flags, 8) && rr !== 255, ' 次/min'),
      'HR 置信度': (confidence & 15) + '/15', 'RR 置信度': (confidence >> 4) + '/15',
      RSSI: valid(rssi, has(flags, 64) && rssi !== -128, ' dBm'),
      '体表温度': valid(d.getInt16(18, true) / 256, has(flags, 32), ' °C'),
      '活动量': valid(u32(20) / 65536, has(flags, 128), ' g'),
      '扩展标志': hex(u8(24)) + ' · ' + bitList(u8(24), ['稳定等待', '活动']),
      '设备号 ASCII': device, '记录修订': u8(28), '提交标记': hex(u8(29)), '记录 CRC16': hex(expected, 4),
    }),
  };
}

const dims = [
  ['ax_std__1s', 'm/s²', 0x2100], ['ay_std__1s', 'm/s²', 0x2100], ['az_std__1s', 'm/s²', 0x2100],
  ['gx_std__1s', 'rad/s', 0x100], ['gy_std__1s', 'rad/s', 0x100], ['gz_std__1s', 'rad/s', 0x100],
  ['acc_norm_std__1s', 'm/s²', 0x2100], ['dynamic_norm_rms__1s', 'm/s²', 0x2100],
  ['dynamic_norm_p95__1s', 'm/s²', 0x2100], ['dynamic_norm_std__1s', 'm/s²', 0x2100],
  ['gyro_norm_rms__1s', 'rad/s', 0x100], ['gyro_norm_p95__1s', 'rad/s', 0x100], ['gyro_norm_std__1s', 'rad/s', 0x100],
  ['jerk_rms__1s', 'm/s³', 0x2100], ['acc_norm_dominant_hz__1s', 'Hz', 0x20],
  ['acc_norm_centroid_hz__1s', 'Hz', 0x20], ['acc_norm_spectral_entropy__1s', '', 0x20],
  ['acc_norm_band_0_2__1s', '', 0x20], ['acc_norm_band_2_5__1s', '', 0x20], ['acc_norm_band_5_10__1s', '', 0x20],
  ['gyro_norm_dominant_hz__1s', 'Hz', 0x40], ['gyro_norm_centroid_hz__1s', 'Hz', 0x40],
  ['gyro_norm_spectral_entropy__1s', '', 0x40], ['gyro_norm_band_0_2__1s', '', 0x40],
  ['gyro_norm_band_2_5__1s', '', 0x40], ['gyro_norm_band_5_10__1s', '', 0x40],
  ['gravity_direction_change_deg__1s', '°', 0x2100], ['acc_norm_acf_strength__4s', '', 0x4200],
  ['acc_norm_acf_hz__4s', 'Hz', 0x4200, 0x800], ['gyro_norm_acf_strength__4s', '', 0x200],
  ['gyro_norm_acf_hz__4s', 'Hz', 0x200, 0x1000],
];

function features(d) {
  const {u8, u16, f32} = num(d);
  if (u8(32) !== 2 || u8(33) > 200) throw new Error('实时特征 schema 或历史点数异常');
  const flags = u16(34);
  const fields = {
    schema: u8(32), '历史点数': u8(33),
    '特征标志': hex(flags, 4) + ' · ' + bitList(flags, [
      'VALID', 'WARMUP', 'GAP', 'ACTIVE', 'MIXED', 'ACC_SPECTRUM', 'GYRO_SPECTRUM',
      'RESAMPLED', 'CORE_VALID', 'PERIOD_VALID', 'MIXED4', 'ACC_PERIOD_FOUND',
      'GYRO_PERIOD_FOUND', 'ACC_CORE_VALID', 'ACC_PERIOD_VALID',
    ]),
  };
  const values = {};
  dims.forEach(([name, unit, mask, peak], i) => {
    const raw = f32(36 + 4 * i);
    values[name] = valid(raw, Number.isFinite(raw) && has(flags, mask) && (!peak || has(flags, peak)), unit ? ' ' + unit : '');
  });
  return [group('特征窗口', fields), group('31 维特征', values)];
}

const healthNames = ['IMU', '采样时序', '样本队列', '生命体征', null, '存储', 'BLE', '内存', '看门狗', '低电量'];
const quality = ['预热', '正常', '可疑', '运动', '无效', '冲击'];
function diag(d) {
  const {u8, u16, u32, f32} = num(d);
  const subtype = hexBytes(bytes(d).subarray(0, 2));
  const info = { '诊断子类型': subtype };
  if (subtype === '03 02') {
    const flags = u8(2), metrics = u8(13), hr = u8(8), rr = u8(9);
    const names = ['佩戴', '佩戴已判定', '绝对静止', '静息', '运动否决', '已确认佩戴', 'HR 有效', 'RR 有效'];
    Object.assign(info, {
      '穿戴和动作标志': hex(flags) + ' · ' + bitList(flags, names),
      '规则状态': rule(u8(3)), '估计器状态': enumValue(u8(4), ['预热', '有效', '质量拒绝', '恢复中', '时间缺口', '参数错误']),
      '可用窗口': hex(u8(5)) + ' · ' + bitList(u8(5), ['10 s', '20 s', '30 s']),
      '佩戴兼容字段': hex(u16(6), 4),
      '心率': valid(hr, has(flags, 64) && hr !== 255, ' 次/min'), '呼吸率': valid(rr, has(flags, 128) && rr !== 255, ' 次/min'),
      'HR 置信度': (u8(10) & 15) + '/15', 'RR 置信度': (u8(10) >> 4) + '/15',
      '原始信号质量': enumValue(u8(11), quality), '过零质量': enumValue(u8(12), quality),
      '指标标志': hex(metrics) + ' · ' + bitList(metrics, ['穿戴指标有效', '动作指标有效', '睡眠']),
      '采样 uptime': u32(14) + ' ms', '2 s 去均值 RMS': valid(f32(18), has(metrics, 1), ' m/s²'),
      '2 s 相邻加速度差': valid(f32(22), has(metrics, 1), ' m/s²'), '200 ms 动作 RMS': valid(f32(26), has(metrics, 2), ' m/s²'),
      '穿戴指标年龄': valid(u16(30), u16(30) !== 65535, ' ms'),
    });
    return {label: '生命体征与穿戴', info};
  }
  if (subtype === '01 00') {
    Object.assign(info, {
      '当前健康位': hex(u16(2), 4) + ' · ' + bitList(u16(2), healthNames),
      '累计健康位': hex(u16(4), 4) + ' · ' + bitList(u16(4), healthNames),
      uptime: u32(6) + ' s', '兼容电池 ADC': u16(10), '堆最小余量': u16(12) + ' B',
      '任务栈最小余量': u16(14) + ' B', '任务 ID': u8(16), '队列峰值': u8(17),
      '采样读取失败': u16(18), '周期迟到': u8(20), '周期超时': u8(21), '队列满': u8(22),
      '跳样': u8(23), '保留字节': hexBytes(bytes(d).subarray(24, 28)), '空闲千分比': u16(28) + ' ‰',
      '最近错误模块': u8(30), '最近错误码低字节': hex(u8(31)),
    });
    return {label: '系统诊断摘要', info};
  }
  if (subtype === '01 01') {
    Object.assign(info, {
      '级别': u8(2), '模块': u8(3), '事件码': hex(u16(4), 4), uptime: u32(6) + ' ms',
      '事件序号': u32(10), '重复计数': u16(14), '详情 0': hex(u32(16), 8),
      '详情 1': hex(u32(20), 8), '详情 2': hex(u32(24), 8), '兼容电池 ADC': u16(28),
      '连接／推流状态': hex(u8(30)), '保留字节': hex(u8(31)),
    });
    return {label: '系统诊断事件', info};
  }
  info['原始诊断负载'] = hexBytes(bytes(d));
  return {label: '未知诊断', info};
}

const pmStates = ['NORMAL', 'QUIET_WAIT', 'PREPARING', 'SLEEPING', 'VERIFY_MOTION', 'MEASURING', 'DELIVERING', 'FAULT'];
const pmReasons = [
  'NONE', 'QUIET', 'TIMER', 'WOM', 'ACTIVITY', 'SHORT_MOTION', 'WAKE_STORM', 'LIVE', 'NO_SESSION',
  'WARMUP', 'QUALITY', 'GAP', 'TIMEOUT', 'PREPARE_FAILED', 'RESTORE_FAILED', 'REMOVED', 'BLOCKED', 'UNKNOWN_WAKE',
];
function power(d) {
  const {u8, u16, u32} = num(d);
  const flags = u8(3), bootId = u32(4), sequence = u32(8), now = u32(12), tx = u32(64), txBoot = u32(68);
  if (u8(0) !== 1 || u8(1) >= pmStates.length || u8(2) >= pmReasons.length || has(flags, 0x80)) {
    throw new Error('电源状态 schema、枚举或标志异常');
  }
  return {
    ack: {bootId, sequence}, details: group('电源与测量状态', {
      schema: u8(0), '状态': enumValue(u8(1), pmStates), '原因': enumValue(u8(2), pmReasons),
      '标志': hex(flags) + ' · ' + bitList(flags, ['HR 有效', 'RR 有效', 'LIVE 有效', '佩戴会话资格', '下次测量时间有效', '末次有效样本时间有效', '时间不确定']),
      boot_id: hex(bootId, 8), '电源事件序号': sequence, '事件 uptime': now + ' ms', '测量轮次': u32(16),
      '末次有效样本': valid(u32(20), has(flags, 32), ' ms'), '下次测量': valid(u32(24), has(flags, 16), ' ms'),
      'LIVE token': hex(u32(28), 8), 'LIVE 到期时间': valid(u32(32), has(flags, 4), ' ms'),
      '首次 PMU IRQ status': hex(u16(36), 4), '首次 PMU IRQ raw': hex(u16(38), 4), '故障码': hex(u16(40), 4),
      'HR 不可用原因': enumValue(u8(42), pmReasons), 'RR 不可用原因': enumValue(u8(43), pmReasons),
      '心率': valid(u16(44) / 100, has(flags, 1), ' 次/min'), '呼吸率': valid(u16(46) / 100, has(flags, 2), ' 次/min'),
      'HR 置信度': valid(u16(48) / 1000, has(flags, 1)), 'RR 置信度': valid(u16(50) / 1000, has(flags, 2)),
      '首次 GPIO 电平': u8(52), 'IMU STATUS1': hex(u8(53)), '保留字节': hexBytes(bytes(d).subarray(54, 56)),
      '佩戴会话依据': u32(56) + ' ms', '保留日志溢出计数': u32(60), '发送端 uptime': tx + ' ms',
      '发送端 boot_id': hex(txBoot, 8), '发送时事件年龄': bootId === txBoot ? ((tx - now) | 0) + ' ms' : '跨启动',
    }),
  };
}

export function parseFrame(d) {
  if (d.byteLength < 8) throw new Error('通知帧少于 8 B');
  const {u8, u16} = num(d);
  const type = u8(2), length = u8(3), expected = u16(d.byteLength - 2);
  if (u8(0) !== 0xa5 || u8(1) !== 7 || length + 8 !== d.byteLength) throw new Error('帧头、版本或长度不匹配');
  const calculated = crc16(bytes(d).subarray(0, d.byteLength - 2));
  if (calculated !== expected) throw new Error('通知 CRC 错误，期待 ' + hex(calculated, 4) + '，收到 ' + hex(expected, 4));
  const expectedLength = {0x31: 32, 0x32: 32, 0x33: 32, 0x42: 160, 0x43: 72}[type];
  if (expectedLength && length !== expectedLength) throw new Error('类型 ' + hex(type) + ' 的负载长度异常');
  const seq = u16(4), payload = new DataView(d.buffer, d.byteOffset + 6, length);
  const result = {type, seq, label: '未知类型', groups: [group('通知帧头', {
    '帧头': hex(u8(0)), '协议版本': u8(1), '帧类型': hex(type), '负载长度': length + ' B',
    '整帧长度': d.byteLength + ' B', '通知序号': seq, '帧 CRC16': hex(expected, 4) + ' · 通过',
  })]};
  if (type === 0x31 || type === 0x32 || type === 0x42) {
    const base = record(payload);
    result.recordId = base.recordId;
    result.label = {0x31: '基础实时', 0x32: '历史记录', 0x42: '实时特征'}[type];
    result.groups.push(base.details);
    if (type === 0x42) result.groups.push(...features(payload));
  } else if (type === 0x33) {
    const diagnostic = diag(payload);
    result.label = diagnostic.label;
    result.groups.push(group(diagnostic.label, diagnostic.info));
  } else if (type === 0x43) {
    const event = power(payload);
    result.label = '电源状态';
    result.ack = event.ack;
    result.groups.push(event.details);
  } else {
    result.groups.push(group('未定义帧', {'原始负载': hexBytes(bytes(payload))}));
  }
  return result;
}

export function commandWithU32s(opcode, values) {
  const packet = new Uint8Array(1 + 4 * values.length);
  const d = new DataView(packet.buffer);
  packet[0] = opcode;
  values.forEach((value, i) => d.setUint32(1 + 4 * i, value, true));
  return packet;
}

