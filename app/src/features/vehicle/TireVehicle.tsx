/** Flat plan view. Both axles line up with their corresponding pressure readings. */
export function TireVehicle() {
  return <svg className="gwm-suv" viewBox="0 0 100 200" aria-hidden="true">
    <rect x="16" y="9" width="68" height="182" rx="23" fill="#d7e4f2" stroke="#819ab4" strokeWidth="4" />
    <path fill="#6c86a1" d="M25 53 Q50 43 75 53 L69 76 Q50 71 31 76Z
      M31 138 Q50 142 69 138 L75 157 Q50 165 25 157Z" />
    <g fill="#344f6b">
      {[5, 81].map(x => [50, 150].map(y =>
        <rect key={x + '-' + y} x={x} y={y - 18} width="14" height="36" rx="6" />
      ))}
    </g>
  </svg>;
}
