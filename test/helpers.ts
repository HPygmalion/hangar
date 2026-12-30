import jsYaml from 'js-yaml';

export const yaml = {
    load: (text: string): any => jsYaml.load(text),
    dump: (value: unknown): string => jsYaml.dump(value),
};
