import type { Child } from 'hono/jsx';

export interface ActionConfig {
  key?: string;
  type?: 'button' | 'submit' | 'reset';
  icon?: string;
  label?: string;
  hideLabelOnMobile?: boolean;
  className?: string;
  title?: string;
  attrs?: Record<string, any>;
}

export interface ValidationMessageConfig {
  show?: string;
  className?: string;
  icon?: string;
  text?: string;
  textExpr?: string;
}

export interface ValidationConfig {
  error?: ValidationMessageConfig;
  success?: ValidationMessageConfig;
  button?: ActionConfig;
}

export interface TextareaWithActionsProps {
  id?: string;
  name?: string;
  label?: Child;
  labelPrefix?: Child;
  placeholder?: string;
  required?: boolean;
  rows?: number;
  model?: string;
  variant?: 'default' | 'mono';
  containerClass?: string;
  textareaClass?: string;
  labelWrapperClass?: string;
  labelActions?: ActionConfig[];
  labelActionsWrapperClass?: string;
  inlineActions?: ActionConfig[];
  inlineActionsWrapperClass?: string;
  textareaAttrs?: Record<string, any>;
  preserveLabelSpace?: boolean;
  children?: Child;
}

export interface ValidatedTextareaProps extends TextareaWithActionsProps {
  paste?: boolean | ActionConfig;
  clear?: boolean | ActionConfig;
  pasteLabel?: string;
  clearLabel?: string;
  pasteTitle?: string;
  clearTitle?: string;
  validation?: ValidationConfig;
}

export interface SubscribeLinksData {
  xray: string;
  singbox: string;
  clash: string;
  surge: string;
}
