export interface MobileLocation { tab: string; opened: string }
export const mobileHome: MobileLocation = { tab: "accueil", opened: "" };
const key = "easygestMobile";
const depth = (location: MobileLocation) => location.opened ? 2 : location.tab === "accueil" ? 0 : 1;

export function mobileBackTarget(location: MobileLocation): MobileLocation | null {
  if (location.opened) return { ...location, opened: "" };
  return location.tab === "accueil" ? null : { ...mobileHome };
}

export function createMobileHistory(history: Pick<History, "state" | "pushState" | "replaceState" | "go">,
  changed: (location: MobileLocation) => void) {
  const read = (): MobileLocation => history.state?.[key] ?? { ...mobileHome };
  const write = (location: MobileLocation, push = false) => {
    const state = { ...history.state, [key]: location };
    if (push) history.pushState(state, "");
    else history.replaceState(state, "");
    changed(location);
  };
  let pending: MobileLocation | null = null;
  write(read());
  return {
    navigate(location: MobileLocation) {
      const difference = depth(location) - depth(read());
      if (difference < 0) { pending = location; history.go(difference); }
      else write(location, difference > 0);
    },
    pop() {
      const location = pending ?? read();
      pending = null;
      write(location);
    },
    current: read,
  };
}
