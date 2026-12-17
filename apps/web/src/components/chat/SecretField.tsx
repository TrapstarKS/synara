import { useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { InputGroup, InputGroupAddon } from "~/components/ui/input-group";
import { EyeIcon, HiddenIcon } from "~/lib/icons";

// Keep the actual value out of React state, cached drafts and serialized HTML.
export function useSecretField() {
  const input = useRef<HTMLInputElement>(null);
  const descriptionId = useId();
  const [filled, setFilled] = useState(false);
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    const element = input.current;
    const hide = () => setRevealed(false);
    const clear = () => {
      hide();
      if (element) element.value = "";
      setFilled(false);
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("blur", hide);
    window.addEventListener("pagehide", clear);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("blur", hide);
      window.removeEventListener("pagehide", clear);
      if (element) element.value = "";
    };
  }, []);
  const take = () => {
    const value = input.current?.value ?? "";
    if (input.current) input.current.value = "";
    setFilled(false);
    setRevealed(false);
    return value;
  };
  return { input, descriptionId, filled, setFilled, revealed, setRevealed, take };
}

export function SecretField(props: {
  field: ReturnType<typeof useSecretField>;
  className?: string;
  onMultilinePaste: () => void;
  label: string;
  placeholder: string;
  showLabel: string;
  hideLabel: string;
  disabled: boolean;
  invalid?: boolean;
  onChange: (value: string) => boolean;
}) {
  const { field, disabled } = props;
  return (
    <InputGroup
      className={props.className}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) field.setRevealed(false);
      }}
    >
      <Input
        unstyled
        nativeInput
        ref={field.input}
        type={field.revealed ? "text" : "password"}
        onChange={(event) => {
          const hasValue = props.onChange(event.target.value);
          if (!hasValue) field.setRevealed(false);
          field.setFilled(hasValue);
        }}
        onPaste={(event) => {
          if (/[\r\n]/.test(event.clipboardData.getData("text/plain"))) {
            event.preventDefault();
            field.take();
            props.onMultilinePaste();
          }
        }}
        placeholder={props.placeholder}
        aria-label={props.label}
        aria-describedby={field.descriptionId}
        aria-invalid={props.invalid || undefined}
        autoComplete="new-password"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        disabled={disabled}
      />
      <InputGroupAddon align="inline-end">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={field.revealed ? props.hideLabel : props.showLabel}
          disabled={!field.filled || disabled}
          onClick={() => field.setRevealed((current) => !current)}
        >
          {field.revealed ? (
            <HiddenIcon className="size-4" aria-hidden />
          ) : (
            <EyeIcon className="size-4" aria-hidden />
          )}
        </Button>
      </InputGroupAddon>
    </InputGroup>
  );
}
