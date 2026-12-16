use core_foundation::data::CFData;
use keyring::macos::{MacCredential, decode_error};
use security_framework::item::{
    ItemAddOptions, ItemAddValue, ItemClass, ItemSearchOptions, ItemUpdateOptions, ItemUpdateValue,
    Location, update_item,
};
use security_framework::os::macos::keychain::{SecKeychain, SecPreferencesDomain};

const LABEL: &str = "Usine – Remote instance sign-in";

pub(super) fn save_token(service: &str, key: &str, secret: &str) -> keyring::Result<()> {
    let credential = MacCredential::new_with_target(None, service, key)?;
    let keychain =
        SecKeychain::default_for_domain(SecPreferencesDomain::User).map_err(decode_error)?;
    save_in(keychain, &credential, secret)
}

// Keep the service and account that keyring uses for reads and deletes. The label is display
// metadata and can differ on entries saved by earlier versions.
fn save_in(keychain: SecKeychain, credential: &MacCredential, secret: &str) -> keyring::Result<()> {
    let data = CFData::from_buffer(secret.as_bytes());
    let mut query = ItemSearchOptions::new();
    query
        .keychains(std::slice::from_ref(&keychain))
        .class(ItemClass::generic_password())
        .service(&credential.service)
        .account(&credential.account);
    let mut update = ItemUpdateOptions::new();
    update
        .set_label(LABEL)
        .set_value(ItemUpdateValue::Data(data.clone()));
    match update_item(&query, &update).map_err(decode_error) {
        Err(keyring::Error::NoEntry) => ItemAddOptions::new(ItemAddValue::Data {
            class: ItemClass::generic_password(),
            data,
        })
        .set_location(Location::FileKeychain(keychain))
        .set_service(&credential.service)
        .set_account_name(&credential.account)
        .set_label(LABEL)
        .add()
        .map_err(decode_error),
        result => result,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires an unlocked disposable keychain at USINE_TEST_KEYCHAIN"]
    fn labels_new_and_legacy_tokens_without_changing_their_lookup_keys() {
        let path = std::env::var_os("USINE_TEST_KEYCHAIN").expect("disposable keychain path");
        let keychain = SecKeychain::open(path).expect("open disposable keychain");
        let service = format!("dev.usine.test.{}", uuid::Uuid::new_v4());
        keychain
            .set_generic_password(&service, "connection:old", b"before")
            .expect("seed a token with the old label");

        for account in ["connection:new", "connection:old"] {
            let credential = MacCredential::new_with_target(None, &service, account).expect("key");
            save_in(keychain.clone(), &credential, account).expect("save token");
            ItemSearchOptions::new()
                .keychains(std::slice::from_ref(&keychain))
                .class(ItemClass::generic_password())
                .service(&service)
                .account(account)
                .label(LABEL)
                .search()
                .expect("find token by label");
        }

        for account in ["connection:new", "connection:old"] {
            let (value, item) = keychain
                .find_generic_password(&service, account)
                .expect("find token by service and account");
            assert_eq!(&*value, account.as_bytes());
            item.delete();
        }
    }
}
