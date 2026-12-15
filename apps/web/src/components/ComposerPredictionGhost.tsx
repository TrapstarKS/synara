// FILE: ComposerPredictionGhost.tsx
// Purpose: The dimmed suggestion followed by an inline touch action or Tab hint.
//          Both wrap in the editor's grid cell so the composer grows with the full suggestion.
// Layer: Composer UI
// Exports: ComposerPredictionGhost

import { useIsMobile, useMediaQuery } from "~/hooks/useMediaQuery";
import { useTranslation } from "~/i18n";
import { COMPOSER_PREDICTION_ACCEPT_KEY_LABEL } from "~/lib/composerPrediction";
import { cn } from "~/lib/utils";
import {
  COMPOSER_EDITOR_TYPOGRAPHY_CLASS_NAME,
  COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME,
} from "./chat/composerPickerStyles";
import { Button } from "./ui/button";
import { ShortcutKbd } from "./ui/kbd";

export function ComposerPredictionGhost({
  suggestion,
  onAccept,
  disabled,
  className,
}: {
  suggestion: string;
  onAccept?: (() => void) | undefined;
  disabled?: boolean;
  className?: string | undefined;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const coarsePointer = useMediaQuery({ pointer: "coarse" });
  const tailStart = Math.max(0, suggestion.search(/\S+\s*$/u));

  return (
    <div
      dir="auto"
      className={cn(
        "pointer-events-none min-w-0 wrap-anywhere",
        COMPOSER_EDITOR_TYPOGRAPHY_CLASS_NAME,
        className,
      )}
      data-testid="composer-prediction"
    >
      {/* The text and chip alone, so the single-row layout can measure their natural width. */}
      <span className={COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME} data-prediction-line="">
        {suggestion.slice(0, tailStart)}
        <span className="inline-flex max-w-full items-end align-top">
          <span className="min-w-0" data-prediction-tail="">
            {suggestion.slice(tailStart)}
          </span>
          <span className="ms-1.5 inline-flex h-[1lh] shrink-0 items-center">
            {onAccept && (isMobile || coarsePointer) ? (
              <Button
                key={suggestion}
                type="button"
                variant="subtle"
                size="chip"
                shape="capsule"
                // Keep the coarse-pointer hit area on this line: an oversized pseudo-element
                // covers the text above and makes even a single line scroll.
                className="pointer-events-auto min-w-12 max-h-full pointer-coarse:after:hidden"
                disabled={disabled}
                aria-label={`${t("common:use")} ${suggestion}`}
                onPointerDown={(event) => event.preventDefault()}
                onClick={onAccept}
              >
                {t("common:use")}
              </Button>
            ) : (
              <ShortcutKbd
                dir="ltr"
                shortcutLabel={COMPOSER_PREDICTION_ACCEPT_KEY_LABEL}
                className="max-h-full"
              />
            )}
          </span>
        </span>
      </span>
    </div>
  );
}
