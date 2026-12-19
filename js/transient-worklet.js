/*
 * Подавитель щелчков (клавиатура, мышь, хлопки). RNNoise плохо справляется с короткими
 * импульсами: он считает их частью голоса. Здесь работает другой признак — скачок энергии
 * в верхних частотах (выше ~3 кГц), которого у гласных нет, а у клика он есть и очень резкий.
 * Звук задерживается на 4 мс, чтобы сбавить громкость ДО того, как щелчок дойдёт до выхода.
 * Если «скачок» длится дольше ~50 мс, это не клик (например, «с» или «ш»): подавление снимается.
 */
class TransientSuppressor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    const sr = sampleRate;
    this.ratio = o.ratio || 5;
    this.duck = o.duckGain || 0.12;
    this.floor = o.floor || 0.004;
    this.la = Math.max(1, Math.round(sr * 0.004));
    this.buf = new Float32Array(this.la);
    this.w = 0;
    this.lpA = 1 - Math.exp(-2 * Math.PI * (o.fc || 6000) / sr);
    this.lp = 0;
    this.lp2 = 0;
    this.lp3 = 0;
    this.fastDecay = Math.exp(-1 / (sr * 0.002));
    this.slow = 1 - Math.exp(-1 / (sr * 0.08));
    this.es = 0.001;
    this.ef = 0;
    this.holdMax = Math.round(sr * 0.025);
    this.maxDuck = Math.round(sr * 0.05);
    this.hold = 0;
    this.duckLen = 0;
    this.g = 1;
    this.relCoef = 1 - Math.exp(-1 / (sr * 0.01));
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;
    const x = input[0];
    const y = output[0];
    for (let i = 0; i < x.length; i++) {
      const s = x[i];
      this.lp += this.lpA * (s - this.lp);
      const h1 = s - this.lp;
      this.lp2 += this.lpA * (h1 - this.lp2);
      const h2 = h1 - this.lp2;
      this.lp3 += this.lpA * (h2 - this.lp3);
      const a = Math.abs(h2 - this.lp3); // верхние частоты, три каскада (18 дБ/окт): гласные сюда почти не попадают
      this.ef = a > this.ef ? a : this.ef * this.fastDecay;
      const spike = this.ef > this.floor && this.ef > this.ratio * this.es;
      if (spike && this.duckLen < this.maxDuck) this.hold = this.holdMax;
      if (this.hold > 0) {
        this.hold--;
        this.duckLen++;
        this.es += this.slow * 0.1 * (a - this.es); // пока давим клик, не считаем его «фоном»
      } else {
        this.duckLen = 0;
        this.es += this.slow * (a - this.es);
      }
      if (this.duckLen >= this.maxDuck) this.es = Math.max(this.es, this.ef * 0.8); // долго и громко — значит речь
      if (this.hold > 0) this.g = this.duck;
      else this.g += (1 - this.g) * this.relCoef;
      const delayed = this.buf[this.w];
      this.buf[this.w] = s;
      this.w = (this.w + 1) % this.la;
      y[i] = delayed * this.g;
    }
    for (let c = 1; c < output.length; c++) output[c].set(y);
    return true;
  }
}
registerProcessor('low-transient-suppressor', TransientSuppressor);
