export type GwmVehicleState = {
  locked: null; windowsClosed: null; sunroofClosed: null; trunkOpen: null;
  boxLockOpen: null; leftDoorOpen: null; rightDoorOpen: null;
  parking: null;
};

/** Until an authorized provider returns trusted vehicle telemetry, all readings remain unknown. */
export const UNKNOWN_GWM_VEHICLE: GwmVehicleState = {
  locked: null, windowsClosed: null, sunroofClosed: null, trunkOpen: null,
  boxLockOpen: null, leftDoorOpen: null, rightDoorOpen: null,
  parking: null,
};
