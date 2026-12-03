import { createContext, useContext } from 'react';

export interface MapsConfigContextValue {
  googleMapsApiKey: string;
  quotaExceeded: boolean;
  authFailed: boolean;
}

export const MapsConfigContext = createContext<MapsConfigContextValue>({
  googleMapsApiKey: '',
  quotaExceeded: false,
  authFailed: false,
});

export function useMapsConfig(): MapsConfigContextValue {
  return useContext(MapsConfigContext);
}
