import { useEffect, useState } from "react";

export function useNarrow(width = 600) {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(`(max-width: ${width}px)`);
    const changed = () => setMatches(media.matches);
    changed();
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, [width]);
  return matches;
}
