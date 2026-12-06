interface AiProcessingNoticeProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * Explains what happens to a private repository's code and asks for agreement. Shown when
 * connecting a private repository and again from its card if the user skipped it.
 */
export function AiProcessingNotice({ checked, onChange }: AiProcessingNoticeProps) {
  return (
    <div className="rounded-lg border border-amber-800 bg-amber-950/60 p-4 text-sm text-amber-100">
      <p className="font-medium">This repository is private</p>
      <p className="mt-2">
        CodeAtlas&apos;s AI features work by sending relevant parts of a repository&apos;s code to
        Google&apos;s Gemini API. On Gemini&apos;s free tier, Google may use what is sent to improve
        its products.
      </p>
      <p className="mt-2">
        For a private repository CodeAtlas does this only after you agree. Without your agreement
        the repository can still be connected, but its AI features stay off.
      </p>
      <label className="mt-3 flex items-start gap-2">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
          className="mt-0.5"
        />
        <span>I agree that CodeAtlas may send code from this repository to Gemini.</span>
      </label>
    </div>
  );
}
