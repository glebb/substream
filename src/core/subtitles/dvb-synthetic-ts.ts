/**
 * Test-only: wraps synthetic DVB subtitle PES packets in a minimal MPEG-TS
 * (PAT, PMT with a subtitling descriptor, PCR) so an external decoder can
 * read them.
 */
function crc32(bytes: number[]): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let i = 0; i < 8; i += 1) crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) : (crc << 1);
    crc >>>= 0;
  }
  return crc >>> 0;
}

function section(tableId: number, idExtension: number, body: number[]): number[] {
  const length = 5 + body.length + 4;
  const head = [tableId, 0xb0 | (length >> 8), length & 255, idExtension >> 8, idExtension & 255, 0xc1, 0, 0, ...body];
  const crc = crc32(head);
  return [...head, crc >>> 24, (crc >> 16) & 255, (crc >> 8) & 255, crc & 255];
}

function ptsSeconds(pes: Uint8Array): number {
  return (((pes[9]! & 14) * 0x20000000) + (pes[10]! * 0x400000) + ((pes[11]! & 254) * 0x4000) + (pes[12]! * 128) + ((pes[13]! & 254) / 2)) / 90_000;
}

export function muxDvbSubtitleTs(pesPackets: Uint8Array[], pageId: number, endSeconds: number): Uint8Array {
  const SUBTITLE_PID = 0x101, PMT_PID = 0x1000, PCR_PID = 0x100;
  const counters = new Map<number, number>();
  const out: number[] = [];
  const packets = (pid: number, payload: number[], start: boolean, pcrSeconds?: number) => {
    let offset = 0, first = true;
    while (offset < payload.length || first) {
      const counter = counters.get(pid) ?? 0;
      let adaptation: number[] = [];
      if (first && pcrSeconds !== undefined) {
        const base = Math.round(pcrSeconds * 90_000);
        adaptation = [7, 0x10, Math.floor(base / 0x2000000) & 255, (base >> 17) & 255, (base >> 9) & 255, (base >> 1) & 255, ((base & 1) << 7) | 0x7e, 0];
      }
      const room = 184 - adaptation.length;
      const chunk = payload.slice(offset, offset + room);
      if (chunk.length < room) {
        const padding = room - chunk.length;
        if (!adaptation.length) adaptation = padding === 1 ? [0] : [padding - 1, 0, ...new Array<number>(padding - 2).fill(0xff)];
        else { adaptation[0] = adaptation[0]! + padding; adaptation.push(...new Array<number>(padding).fill(0xff)); }
      }
      const hasPayload = chunk.length > 0;
      if (hasPayload) counters.set(pid, (counter + 1) & 15);
      out.push(0x47, ((first && start) ? 0x40 : 0) | (pid >> 8), pid & 255, (adaptation.length ? 0x20 : 0) | (hasPayload ? 0x10 : 0) | counter, ...adaptation, ...chunk);
      offset += chunk.length; first = false;
    }
  };
  const pat = [0, ...section(0x00, 1, [0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 255])];
  const descriptor = [0x59, 8, 0x66, 0x69, 0x6e, 0x10, pageId >> 8, pageId & 255, pageId >> 8, pageId & 255];
  const pmt = [0, ...section(0x02, 1, [0xe0 | (PCR_PID >> 8), PCR_PID & 255, 0xf0, 0, 0x06, 0xe0 | (SUBTITLE_PID >> 8), SUBTITLE_PID & 255, 0xf0 | (descriptor.length >> 8), descriptor.length & 255, ...descriptor])];
  const queue = pesPackets.map((pes) => ({ pes, at: ptsSeconds(pes) })).sort((a, b) => a.at - b.at);
  let next = 0;
  for (let time = 0; time <= endSeconds + 1e-6; time += 0.1) {
    packets(0, pat, true);
    packets(PMT_PID, pmt, true);
    packets(PCR_PID, [], false, time);
    while (next < queue.length && queue[next]!.at <= time + 0.5) packets(SUBTITLE_PID, Array.from(queue[next++]!.pes), true);
  }
  return Uint8Array.from(out);
}
