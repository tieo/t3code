import type { UsageProviderKind } from "@t3tools/contracts/usage";

import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { PROVIDER_PRESENTATION } from "./usageProviders";

export function ProviderMark({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className?: string;
}) {
  return (
    <ProviderInstanceIcon
      driverKind={PROVIDER_PRESENTATION[provider].driverKind}
      displayName={PROVIDER_PRESENTATION[provider].label}
      {...(className === undefined ? {} : { iconClassName: className })}
    />
  );
}
