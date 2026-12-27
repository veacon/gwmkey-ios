import { useEffect, useState } from 'react';
import { AppBar } from '../../ui/components';
import { Icon } from '../../ui/Icon';
import { FanSlider, TemperatureSlider } from './ClimateSliders';

const seats = [
  ['主驾', 1, 'left'], ['副驾', 1, 'right'],
  ['左后', 2, 'left'], ['右后', 2, 'right'],
] as const;
const modes = [
  ['自动', 'climateFan'], ['快速降温', 'snow'], ['快速升温', 'flame'],
] as const;

// All changes are confined to this preview and discarded on exit.
export function GwmClimate({ back }: { back: () => void }) {
  const [target, setTarget] = useState(17);
  const [fan, setFan] = useState(3);
  const [power, setPower] = useState(false);
  const [mode, setMode] = useState('');
  const [levels, setLevels] = useState([0, 0, 0, 0]);
  const [defrost, setDefrost] = useState(false);
  const [schedule, setSchedule] = useState(false);
  useEffect(() => {
    const host = window as Window & { gwmBack?: () => boolean };
    const previous = host.gwmBack;
    host.gwmBack = () => { back(); return true; };
    return () => { host.gwmBack = previous; };
  }, [back]);
  useEffect(() => {
    if (!schedule) return;
    const timeout = window.setTimeout(() => setSchedule(false), 2200);
    return () => window.clearTimeout(timeout);
  }, [schedule]);

  function selectMode(label: string) {
    setPower(true);
    setMode(label);
    if (label === '快速降温') setTarget(17);
    if (label === '快速升温') setTarget(30);
    setFan(label === '自动' ? 3 : 7);
  }

  return <div className="gwm-air">
    <AppBar className="climate-bar"
      leading={<button className="iconbtn" aria-label="返回蓝牙首页" onClick={back}><Icon name="back" size={18} /></button>}
      title={<span className="climate-inside num">—<small>℃</small></span>} sub="车内温度"
      action={<button className="climate-schedule" onClick={() => setSchedule(true)}>预约备车</button>} />
    <div className="page no-nav climate-page">
      <section className="climate-cabin" data-rows="2" data-adjustable="true" aria-label="座舱舒适控制">
        <div className="cabin-panel">
          <div className="cabin-map" data-layout="two">
            <div className="cabin-stage">
              <button className="cabin-switch gwm-defrost" aria-label="前挡风除霜" role="switch"
                aria-checked={defrost} onClick={() => setDefrost(!defrost)}>
                <Icon name="windshieldHeat" size={22} /><span>除霜</span>
              </button>
              {seats.map(([label, row, side], index) => <div key={label} className="cabin-seat" data-row={row} data-side={side}>
                <span className="cabin-seat-label">{label}</span>
                <div className="cabin-seat-actions">
                  <button className="cabin-level" data-feature="heat" data-active={levels[index] > 0}
                    data-level={levels[index]} aria-label={label + '加热 ' + (levels[index] ? levels[index] + ' 档' : '关')}
                    onClick={() => setLevels(old => old.map((n, i) => i === index ? (n + 1) % 4 : n))}>
                    <Icon name="seatHeater" size={23} /><span>{levels[index] || '关'}</span>
                  </button>
                </div>
              </div>)}
            </div>
          </div>
          <p className="cabin-hint" role="status">{schedule ? '预约备车暂未接入' : '仅预览 · 点击座椅切换加热档位'}</p>
        </div>
      </section>
      <section className="climate-deck" data-writable="true" data-cabin="true" aria-label="空调设置预览">
        <TemperatureSlider reading={target} value={target} step={1} range={{ min: 17, max: 30 }}
          onChange={value => { setTarget(value); setPower(true); setMode(''); }} />
        <FanSlider range={{ min: 1, max: 7 }} value={fan}
          onChange={value => { setFan(value); setPower(true); setMode(''); }} />
        <div className="climate-quick">
          <button aria-pressed={power} onClick={() => { setPower(!power); setMode(''); }}>
            <i><Icon name="power" size={25} /></i><span>空调</span>
          </button>
          {modes.map(([label, icon]) => <button key={label} aria-pressed={mode === label} onClick={() => selectMode(label)}>
            <i><Icon name={icon} size={25} /></i><span>{label}</span>
          </button>)}
        </div>
      </section>
    </div>
  </div>;
}
