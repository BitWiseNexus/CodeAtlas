import type { AiUsage } from '@codeatlas/shared';
import { usageText } from './labels';
import { useAiUsage } from './queries';

interface UsageIndicatorProps {
  /** The line to show for the usage; the embedding quota by default. */
  describe?: (usage: AiUsage) => string | null;
}

/**
 * One quiet line about how much of today's AI quota is used. Shows nothing while loading
 * or when the numbers cannot be had: it explains, it is not needed for anything.
 */
export function UsageIndicator({ describe = usageText }: UsageIndicatorProps) {
  const usage = useAiUsage();
  const text = usage.data === undefined ? null : describe(usage.data);
  if (text === null) {
    return null;
  }
  return <p className="text-xs text-slate-500">{text}</p>;
}
