// Types for the parts of UTIF (https://github.com/photopea/UTIF.js) the Fax Centre uses.
declare module 'utif' {
  namespace UTIF {
    type IFD = Record<string, unknown> & { width?: number; height?: number };
  }
  const UTIF: {
    decode(buf: ArrayBuffer): UTIF.IFD[];
    decodeImage(buf: ArrayBuffer, ifd: UTIF.IFD, ifds?: UTIF.IFD[]): void;
    toRGBA8(ifd: UTIF.IFD): Uint8Array;
  };
  export default UTIF;
}
