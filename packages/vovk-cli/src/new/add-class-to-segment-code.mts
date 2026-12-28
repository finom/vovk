import { IndentationText, Project, QuoteKind } from 'ts-morph';
import { findControllersObject } from '../utils/get-segment-controllers.mjs';

// a custom template may export its class as the default
export const hasDefaultExport = (code: string) =>
  !!new Project({ useInMemoryFileSystem: true }).createSourceFile('module.ts', code).getDefaultExportSymbol();

export function addClassToSegmentCode(
  segmentSourceCode: string,
  {
    sourceName,
    compiledName,
    importPath,
    isDefaultExport,
  }: {
    sourceName: string;
    compiledName: string;
    importPath: string;
    isDefaultExport: boolean;
  }
): string {
  const project = new Project({
    // the same output prettier gives, for projects without it
    manipulationSettings: {
      quoteKind: QuoteKind.Single,
      indentationText: IndentationText.TwoSpaces,
      useTrailingCommas: true,
    },
  });
  const sourceFile = project.createSourceFile('route.ts', segmentSourceCode, { overwrite: true });

  const importDeclaration = sourceFile.getImportDeclaration((imp) => {
    return imp.getModuleSpecifierValue() === importPath;
  });

  if (!importDeclaration) {
    sourceFile.addImportDeclaration({
      ...(isDefaultExport ? { defaultImport: sourceName } : { namedImports: [sourceName] }),
      moduleSpecifier: importPath,
    });
  } else if (isDefaultExport) {
    // vovk new --overwrite may change how the file exports the class
    const namedImports = importDeclaration.getNamedImports();
    const named = namedImports.find((item) => item.getText() === sourceName);
    if (!importDeclaration.getDefaultImport()) importDeclaration.setDefaultImport(sourceName);
    if (namedImports.length === 1 && named) importDeclaration.removeNamedImports();
    else named?.remove();
  } else if (!importDeclaration.getNamedImports().some((named) => named.getName() === sourceName)) {
    if (importDeclaration.getDefaultImport()?.getText() === sourceName) importDeclaration.removeDefaultImport();
    importDeclaration.addNamedImport(sourceName);
  }

  const controllers = findControllersObject(sourceFile);
  if (controllers && !controllers.getProperty(compiledName)) {
    controllers.addPropertyAssignment({
      name: compiledName,
      initializer: sourceName,
    });
  }

  return sourceFile.getFullText();
}
