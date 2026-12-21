import { TextAttributes } from "@opentui/core";
import { useState } from "react";
import { Box, Text } from "../elements.ts";
import type { FleetTheme } from "../theme.ts";

export function Action({ theme, label, onClick, active, quiet }: {
  theme: FleetTheme;
  label: string;
  onClick: () => void;
  active?: boolean;
  quiet?: boolean;
}) {
  const [hover, setHover] = useState(false);
  return (
    <Box
      flexShrink={0}
      height={1}
      paddingX={1}
      backgroundColor={active ? theme.primary : hover ? theme.backgroundMenu : quiet ? "transparent" : theme.backgroundElement}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={event => {
        if (event.button !== 0 || event.isDragging) return;
        event.stopPropagation();
        onClick();
      }}
    >
      <Text selectable={false} fg={active ? theme.primaryText : hover ? theme.primary : theme.text} attributes={TextAttributes.BOLD}>
        {label}
      </Text>
    </Box>
  );
}
