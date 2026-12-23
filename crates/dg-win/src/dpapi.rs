use thiserror::Error;
use windows::Win32::Foundation::{LocalFree, HLOCAL};
use windows::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

#[derive(Debug, Error)]
pub enum DpapiError {
    #[error("DPAPI protect failed")]
    ProtectFailed,
    #[error("DPAPI unprotect failed")]
    UnprotectFailed,
}

/// Protect arbitrary bytes with the current Windows user's DPAPI key.
#[allow(unsafe_code)]
pub fn protect_bytes(plain: &[u8]) -> Result<Vec<u8>, DpapiError> {
    let mut input = plain.to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input.len()).map_err(|_| DpapiError::ProtectFailed)?,
        pbData: input.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    // SAFETY: `in_blob` points to valid `input` buffer for the duration of the call;
    // `out_blob` receives a DPAPI-allocated buffer freed below with `LocalFree`.
    let res = unsafe {
        CryptProtectData(
            &in_blob,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if res.is_err() || out_blob.pbData.is_null() {
        return Err(DpapiError::ProtectFailed);
    }

    let len = usize::try_from(out_blob.cbData).unwrap_or(0);
    // SAFETY: `out_blob.pbData` is non-null and valid for `out_blob.cbData` bytes until `LocalFree`.
    let protected = unsafe { std::slice::from_raw_parts(out_blob.pbData, len) }.to_vec();
    // SAFETY: `out_blob.pbData` was allocated by `CryptProtectData`.
    let _ = unsafe { LocalFree(HLOCAL(out_blob.pbData.cast())) };

    Ok(protected)
}

/// Restore DPAPI-protected bytes for the current Windows user.
#[allow(unsafe_code)]
pub fn unprotect_bytes(cipher: &[u8]) -> Result<Vec<u8>, DpapiError> {
    let mut input = cipher.to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input.len()).map_err(|_| DpapiError::UnprotectFailed)?,
        pbData: input.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    // SAFETY: `in_blob` points to valid `input` buffer for the duration of the call;
    // `out_blob` receives a DPAPI-allocated buffer freed below with `LocalFree`.
    let res = unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if res.is_err() || out_blob.pbData.is_null() {
        return Err(DpapiError::UnprotectFailed);
    }

    let len = usize::try_from(out_blob.cbData).unwrap_or(0);
    // SAFETY: `out_blob.pbData` is non-null and valid for `out_blob.cbData` bytes until `LocalFree`.
    let plain = unsafe { std::slice::from_raw_parts(out_blob.pbData, len) }.to_vec();
    // SAFETY: `out_blob.pbData` was allocated by `CryptUnprotectData`.
    let _ = unsafe { LocalFree(HLOCAL(out_blob.pbData.cast())) };

    Ok(plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_protects_and_restores_secret() {
        let secret = b"driftguard-stage1b-dpapi-secret-key";
        let cipher = protect_bytes(secret).unwrap();
        assert_ne!(cipher, secret);
        let plain = unprotect_bytes(&cipher).unwrap();
        assert_eq!(plain, secret);
    }
}
