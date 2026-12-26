use super::*;
use crate::api::types::{Attachment, AttachmentUpload, MAX_ATTACHMENT_BYTES, Uploads};

fn upload() -> AttachmentUpload {
    AttachmentUpload {
        name: "test.txt".into(),
        media_type: "text/plain".into(),
        data: Arc::from(&b"abc"[..]),
    }
}

#[tokio::test]
async fn conversation_attachment_round_trip_uses_inline_uploads_only_on_creation() {
    let reference = json!({"id":"8807af82-35e4-4cce-b9f2-7b2909314e91","name":"test.txt","mediaType":"text/plain","size":3});
    let file: Attachment = serde_json::from_value(reference.clone()).unwrap();
    let reply = reference.clone();
    let (url, requests) = spawn_mock_http(move |r| match (r.method.as_str(),r.target.as_str()) {
        ("POST", "/api/conversations") => MockResponse::json(200, &json!({
            "conversation":{"id":"c","title":"Test","scope":{"_tag":"Instance"},"createdBy":"a","createdAt":"2026-01-01T00:00:00Z"}
        })),
        ("POST", "/api/conversations/c/attachments") => MockResponse::json(200,&reply),
        ("POST", "/api/conversations/c/messages") => MockResponse::json(200,&json!({"message":{"sequence":2}})),
        ("GET", "/api/conversations/c/attachments/8807af82-35e4-4cce-b9f2-7b2909314e91") => MockResponse::json(200,&json!({"reference":reply,"data":"YWJj"})),
        _ => MockResponse::json(404, &json!({})),
    }).await;
    let client = UsineClient::new_remote(url, "device").unwrap();
    client
        .create_conversation(
            None,
            None,
            None,
            "",
            Uploads::new(vec![upload()]).unwrap(),
            None,
        )
        .await
        .unwrap();
    client
        .send_conversation_message("c", "caption", &Uploads::new(vec![upload()]).unwrap(), None)
        .await
        .unwrap();
    assert_eq!(
        client.conversation_attachment("c", &file).await.unwrap(),
        b"abc"
    );
    let renamed = Attachment {
        name: "other.txt".into(),
        ..file
    };
    assert!(matches!(
        client.conversation_attachment("c", &renamed).await,
        Err(ApiError::Protocol(_))
    ));
    let requests = requests.lock().unwrap();
    let body = |i: usize| serde_json::from_str::<Value>(&requests[i].body).unwrap();
    let data = json!({"name":"test.txt","mediaType":"text/plain","data":"YWJj"});
    assert_eq!(body(0)["message"]["body"], "test.txt");
    assert_eq!(body(0)["uploads"][0], data);
    assert_eq!(body(1), data);
    assert_eq!(
        body(2)["body"],
        json!({"text":"caption","attachments":[reference]})
    );
}

#[tokio::test]
async fn invalid_attachment_reports_server_detail_without_posting_a_message() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(422, &json!({
        "code":"conversation.invalid_attachment", "data":{"detail":"Conversation quota reached"}
    }))).await;
    let client = UsineClient::new_remote(url, "device").unwrap();
    let error = client
        .send_conversation_message("c", "", &Uploads::new(vec![upload()]).unwrap(), None)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("Conversation quota reached"));
    assert_eq!(requests.lock().unwrap().len(), 1);
}

#[test]
fn attachment_limits_apply_to_the_combined_message_before_base64_encoding() {
    let full = AttachmentUpload {
        data: vec![1; MAX_ATTACHMENT_BYTES].into(),
        ..upload()
    };
    assert!(Uploads::new(vec![full.clone()]).is_ok());
    assert!(Uploads::new(vec![full, upload()]).is_err());
    assert!(Uploads::new(vec![upload(); 9]).is_err());
}
