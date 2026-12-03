import catalogue from '../standards/controls.json' with { type: 'json' };

export const controlIds = Object.freeze(catalogue.controls);
export const defaultControls = Object.freeze(catalogue.defaults);
if (controlIds.length !== 217 || new Set(controlIds).size !== 217 ||
    !Object.values(defaultControls).every(id => controlIds.includes(id))) {
  throw new Error('invalid AEVF control catalogue');
}
