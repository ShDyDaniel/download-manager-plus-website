import { useSyncExternalStore } from 'react'

const phone = typeof window === 'undefined' ? null : window.matchMedia('(max-width:760px)')

/** Whether the window is a phone's. Two scenes are built otherwise there, not only laid out so. */
export const useNarrow = () =>
  useSyncExternalStore(
    (on) => {
      phone?.addEventListener('change', on)
      return () => phone?.removeEventListener('change', on)
    },
    () => !!phone?.matches,
    () => false,
  )
