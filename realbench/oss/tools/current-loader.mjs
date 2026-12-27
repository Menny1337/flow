import { sassCss, transformSource } from './transforms.mjs';

export default function load(source) {
  if (/\.s[ac]ss$/.test(this.resourcePath)) return sassCss(this.resourcePath, file => this.addDependency(file));
  return transformSource(source, this.resourcePath, this.getOptions());
}
