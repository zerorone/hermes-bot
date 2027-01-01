//! Android Keystore wrapper.
//!
//! The credential JSON is encrypted with an AES-GCM key that never leaves
//! AndroidKeyStore. The ciphertext lives in the app's private files directory.
//! This module is only compiled for Android.

use std::path::Path;

use jni::objects::{JByteArray, JObject, JObjectArray, JString};
use jni::{jni_sig, jni_str, Env, JValue, JavaVM};

use crate::secrets::Login;

const ALIAS: &str = "dev.hermes.bot.credentials";

/// `path` is the ciphertext file, one per saved connection (see `secrets.rs`).
pub fn save(path: &Path, login: &Login) -> Result<(), String> {
    let plain = serde_json::to_vec(login).map_err(|error| format!("locked|{error}"))?;
    let sealed = crypt(&plain, true)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("locked|{error}"))?;
    }
    std::fs::write(path, sealed).map_err(|error| format!("locked|{error}"))?;
    Ok(())
}

pub fn load(path: &Path) -> Result<Option<Login>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let sealed = std::fs::read(path).map_err(|error| format!("locked|{error}"))?;
    let plain = crypt(&sealed, false)?;
    let login = serde_json::from_slice(&plain).map_err(|error| format!("locked|{error}"))?;
    Ok(Some(login))
}

pub fn clear(path: &Path) -> Result<(), String> {
    if path.exists() {
        std::fs::remove_file(path).map_err(|error| format!("locked|{error}"))?;
    }
    Ok(())
}

fn crypt(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    if !encrypt && bytes.len() < 12 {
        return Err("locked|credential blob is truncated".into());
    }
    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) };
    vm.attach_current_thread_for_scope(|env| -> jni::errors::Result<_> {
        let key = secret_key(env)?;
        let transformation = env.new_string("AES/GCM/NoPadding")?;
        let cipher = env
            .call_static_method(
                jni_str!("javax/crypto/Cipher"),
                jni_str!("getInstance"),
                jni_sig!("(Ljava/lang/String;)Ljavax/crypto/Cipher;"),
                &[JValue::Object(&transformation)],
            )?
            .l()?;

        let input = if encrypt {
            env.call_method(
                &cipher,
                jni_str!("init"),
                jni_sig!("(ILjava/security/Key;)V"),
                &[JValue::Int(1), JValue::Object(&key)],
            )?;
            bytes
        } else {
            let (iv, body) = bytes.split_at(12);
            let iv = env.byte_array_from_slice(iv)?;
            let spec = env.new_object(
                jni_str!("javax/crypto/spec/GCMParameterSpec"),
                jni_sig!("(I[B)V"),
                &[JValue::Int(128), JValue::Object(&iv)],
            )?;
            env.call_method(
                &cipher,
                jni_str!("init"),
                jni_sig!("(ILjava/security/Key;Ljava/security/spec/AlgorithmParameterSpec;)V"),
                &[JValue::Int(2), JValue::Object(&key), JValue::Object(&spec)],
            )?;
            body
        };

        let input = env.byte_array_from_slice(input)?;
        let output = env
            .call_method(
                &cipher,
                jni_str!("doFinal"),
                jni_sig!("([B)[B"),
                &[JValue::Object(&input)],
            )?
            .l()?;
        let body = env.convert_byte_array(env.cast_local::<JByteArray>(output)?)?;
        if !encrypt {
            return Ok(body);
        }
        let iv = env
            .call_method(&cipher, jni_str!("getIV"), jni_sig!("()[B"), &[])?
            .l()?;
        let mut sealed = env.convert_byte_array(env.cast_local::<JByteArray>(iv)?)?;
        sealed.extend_from_slice(&body);
        Ok(sealed)
    })
    .map_err(|error| format!("locked|{error}"))
}

fn secret_key<'local>(env: &mut Env<'local>) -> jni::errors::Result<JObject<'local>> {
    let provider = env.new_string("AndroidKeyStore")?;
    let store = env
        .call_static_method(
            jni_str!("java/security/KeyStore"),
            jni_str!("getInstance"),
            jni_sig!("(Ljava/lang/String;)Ljava/security/KeyStore;"),
            &[JValue::Object(&provider)],
        )?
        .l()?;
    env.call_method(
        &store,
        jni_str!("load"),
        jni_sig!("(Ljava/security/KeyStore$LoadStoreParameter;)V"),
        &[JValue::Object(&JObject::null())],
    )?;
    let alias = env.new_string(ALIAS)?;
    let exists = env
        .call_method(
            &store,
            jni_str!("containsAlias"),
            jni_sig!("(Ljava/lang/String;)Z"),
            &[JValue::Object(&alias)],
        )?
        .z()?;
    if !exists {
        generate_key(env, &alias, &provider)?;
    }
    env.call_method(
        &store,
        jni_str!("getKey"),
        jni_sig!("(Ljava/lang/String;[C)Ljava/security/Key;"),
        &[JValue::Object(&alias), JValue::Object(&JObject::null())],
    )?
    .l()
}

fn generate_key(env: &mut Env, alias: &JString, provider: &JString) -> jni::errors::Result<()> {
    let aes = env.new_string("AES")?;
    let generator = env
        .call_static_method(
            jni_str!("javax/crypto/KeyGenerator"),
            jni_str!("getInstance"),
            jni_sig!("(Ljava/lang/String;Ljava/lang/String;)Ljavax/crypto/KeyGenerator;"),
            &[JValue::Object(&aes), JValue::Object(provider)],
        )?
        .l()?;
    let builder = env.new_object(
        jni_str!("android/security/keystore/KeyGenParameterSpec$Builder"),
        jni_sig!("(Ljava/lang/String;I)V"),
        &[JValue::Object(alias), JValue::Int(3)],
    )?;
    let gcm = env.new_string("GCM")?;
    let modes = JObjectArray::<JString>::new(env, 1, &gcm)?;
    env.call_method(
        &builder,
        jni_str!("setBlockModes"),
        jni_sig!("([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;"),
        &[JValue::Object(&modes)],
    )?;
    let padding = env.new_string("NoPadding")?;
    let paddings = JObjectArray::<JString>::new(env, 1, &padding)?;
    env.call_method(
        &builder,
        jni_str!("setEncryptionPaddings"),
        jni_sig!("([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;"),
        &[JValue::Object(&paddings)],
    )?;
    let spec = env
        .call_method(
            &builder,
            jni_str!("build"),
            jni_sig!("()Landroid/security/keystore/KeyGenParameterSpec;"),
            &[],
        )?
        .l()?;
    env.call_method(
        &generator,
        jni_str!("init"),
        jni_sig!("(Ljava/security/spec/AlgorithmParameterSpec;)V"),
        &[JValue::Object(&spec)],
    )?;
    env.call_method(
        &generator,
        jni_str!("generateKey"),
        jni_sig!("()Ljavax/crypto/SecretKey;"),
        &[],
    )?;
    Ok(())
}
