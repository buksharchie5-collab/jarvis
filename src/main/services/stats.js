'use strict';
// Live system telemetry for the HUD and the system_stats tool.
// Fast loop (2 s): CPU load + RAM. Slow loop (6 s): GPU, battery, temperature - on Windows
// these shell out to PowerShell/nvidia-smi and cost ~1-3 s each, so they must not block the HUD.
const si = require('systeminformation');
const { EventEmitter } = require('events');

class Stats extends EventEmitter {
  constructor() {
    super();
    this.latest = {};
    this.gpu = null;
    this.battery = null;
    this.cpuTempC = null;
    this.timer = null;
    this.slowTimer = null;
    this.busy = false;
    this.slowBusy = false;
  }

  start(intervalMs = 2000) {
    if (this.timer) return;
    const tick = async () => {
      if (this.busy) return;
      this.busy = true;
      try {
        this.latest = await this.snapshot(false);
        this.emit('stats', this.latest);
      } catch { /* telemetry is best-effort */ } finally { this.busy = false; }
    };
    const slow = async () => {
      if (this.slowBusy) return;
      this.slowBusy = true;
      try { await this.readSlow(); } finally { this.slowBusy = false; }
    };
    tick();
    slow();
    this.timer = setInterval(tick, intervalMs);
    this.slowTimer = setInterval(slow, 6000);
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.slowTimer);
    this.timer = null;
  }

  async readSlow() {
    const [gpu, battery, temp] = await Promise.all([
      this.readGpu(), si.battery().catch(() => null), si.cpuTemperature().catch(() => null),
    ]);
    this.gpu = gpu;
    this.battery = battery && battery.hasBattery
      ? { percent: battery.percent, charging: battery.isCharging, minutesLeft: battery.timeRemaining > 0 ? battery.timeRemaining : null }
      : null;
    this.cpuTempC = temp && temp.main ? Math.round(temp.main) : null;
  }

  async readGpu() {
    try {
      const g = await si.graphics();
      const ctrl = (g.controllers || []).sort((a, b) => (b.vram || 0) - (a.vram || 0))[0];
      if (!ctrl) return null;
      return {
        model: ctrl.model,
        vendor: ctrl.vendor,
        vramMB: ctrl.memoryTotal || ctrl.vram || 0,
        vramUsedMB: ctrl.memoryUsed ?? null,
        load: ctrl.utilizationGpu ?? null,
        tempC: ctrl.temperatureGpu ?? null,
      };
    } catch {
      return null;
    }
  }

  /** @param {boolean} fresh  re-read the slow sensors first (used by the system_stats tool) */
  async snapshot(fresh = true) {
    if (fresh) await this.readSlow();
    const [load, mem] = await Promise.all([si.currentLoad(), si.mem()]);
    return {
      cpu: Math.round(load.currentLoad),
      cpuTempC: this.cpuTempC,
      ramUsedGB: +(mem.active / 1024 ** 3).toFixed(1),
      ramTotalGB: +(mem.total / 1024 ** 3).toFixed(1),
      ram: Math.round((mem.active / mem.total) * 100),
      gpu: this.gpu ? { ...this.gpu } : null,
      battery: this.battery,
      ts: Date.now(),
    };
  }
}

module.exports = { Stats };
